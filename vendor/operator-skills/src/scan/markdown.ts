// A small, linear-time Markdown segmenter. It does not render Markdown; it only tells the rules
// which parts of a file are prose, code (fenced, indented or inline) or hidden (HTML comments and
// link-reference comments), so a rule can treat "documented in prose" differently from "code that
// runs" and "text a human reviewer never sees".

export type RegionKind = "prose" | "code" | "inline-code" | "comment" | "frontmatter";

export interface Region {
  start: number;
  end: number;
  kind: Exclude<RegionKind, "prose">;
  /** Info-string language of a fenced code block, lower-cased, when given. */
  lang?: string;
  /** For hidden regions that are not HTML comments: what hides them. */
  hidden?: "style" | "template" | "link-title" | "link-comment";
}

export interface Segmented {
  text: string;
  /** Non-prose regions, sorted by start and non-overlapping. Everything else is prose. */
  regions: Region[];
}

const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])\s+/;
const REF_COMMENT = /^ {0,3}\[[^\]\n]*\]:[ \t]*(?:#|<>)[ \t]*(?:\([^\n]*\)|"[^\n]*"|'[^\n]*')?[ \t]*$/;
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
// A reference definition with a title: the title is never rendered (at most a hover tooltip).
const REF_TITLE = /^ {0,3}\[(?:[^\]\n\\]|\\.){1,500}\]:[ \t]*(?:<[^>\n]{0,1000}>|\S{1,2000})[ \t]+("[^"\n]{0,2000}"|'[^'\n]{0,2000}'|\([^()\n]{0,2000}\))[ \t]*$/;
// Raw HTML blocks (CommonMark block type 1, plus <template>): <script> content is code; <style>
// and <template> content is never rendered.
const RAW_BLOCK = /^ {0,3}<(script|style|template)(?=[\s>/]|$)([^>\n]{0,500})/i;
const SCRIPT_TYPE_LANG: [RegExp, string][] = [
  [/python/i, "python"],
  [/(?:x-sh|shell|bash)/i, "bash"],
  [/powershell/i, "powershell"],
];

function indentWidth(line: string): number {
  let w = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === " ") w++;
    else if (c === "\t") w += 4 - (w % 4);
    else break;
  }
  return w;
}

/** Cache for "next occurrence of needle at or after `from`" so repeated misses stay linear. */
class NextFinder {
  private readonly text: string;
  private readonly needle: string;
  private lastFrom = -1;
  private lastHit = -1;

  constructor(text: string, needle: string) {
    this.text = text;
    this.needle = needle;
  }

  find(from: number): number {
    // Results are monotone: if the last search from an earlier position found nothing, or found a
    // hit at or after `from`, that answer still holds.
    if (this.lastFrom >= 0 && from >= this.lastFrom && (this.lastHit === -1 || this.lastHit >= from)) {
      return this.lastHit;
    }
    this.lastFrom = from;
    this.lastHit = this.text.indexOf(this.needle, from);
    return this.lastHit;
  }
}

/**
 * Segment Markdown text. `bodyStart` is the offset where the body starts in SKILL.md (everything
 * before it is frontmatter); pass 0 for other files.
 */
export function segmentMarkdown(text: string, bodyStart = 0): Segmented {
  const regions: Region[] = [];
  if (bodyStart > 0) regions.push({ start: 0, end: bodyStart, kind: "frontmatter" });

  const closeComment = new NextFinder(text, "-->");
  const closeTags = new Map<string, RegexNextFinder>();
  // Paragraph spans [start, end) of prose lines, handed to the inline pass.
  const paragraphs: [number, number][] = [];
  let paraStart = -1;
  let paraEnd = -1;
  const flushPara = (): void => {
    if (paraStart >= 0 && paraEnd > paraStart) paragraphs.push([paraStart, paraEnd]);
    paraStart = -1;
    paraEnd = -1;
  };

  let pos = bodyStart;
  let prevBlank = true;
  let inList = false;
  let prevIndentedCode = false;

  while (pos < text.length) {
    let nl = text.indexOf("\n", pos);
    if (nl === -1) nl = text.length;
    // A CR before the LF (Windows line endings) is not part of the line's content.
    const lineEnd = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    const line = text.slice(pos, lineEnd);
    const next = nl + 1;
    const blank = line.trim() === "";

    if (blank) {
      flushPara();
      prevBlank = true;
      pos = next;
      continue;
    }

    // Fenced code block.
    const fence = FENCE_OPEN.exec(line);
    // A backtick fence's info string may not contain backticks (that is inline code instead).
    if (fence && (fence[1]?.[0] !== "`" || !(fence[2] ?? "").includes("`"))) {
      flushPara();
      const ch = fence[1]?.[0] ?? "`";
      const len = fence[1]?.length ?? 3;
      const info = (fence[2] ?? "").trim();
      const lang = info.slice(0, Math.min(info.length, 40)).split(/[\s{]/)[0]?.toLowerCase() || undefined;
      const closeRe = ch === "`" ? new RegExp(`^\\s*\`{${len},}\\s*$`) : new RegExp(`^\\s*~{${len},}\\s*$`);
      let p = next;
      let end = text.length;
      while (p < text.length) {
        let e = text.indexOf("\n", p);
        if (e === -1) e = text.length;
        if (closeRe.test(text.slice(p, e))) {
          end = e;
          p = e + 1;
          break;
        }
        p = e + 1;
      }
      if (p >= text.length && end === text.length) p = text.length;
      regions.push({ start: pos, end, kind: "code", ...(lang ? { lang } : {}) });
      pos = p;
      prevBlank = false;
      prevIndentedCode = false;
      continue;
    }

    // Indented code block: 4+ columns after a blank line, outside a list.
    const indent = indentWidth(line);
    if (indent >= 4 && ((prevBlank && !inList) || prevIndentedCode) && paraStart < 0) {
      regions.push({ start: pos, end: lineEnd, kind: "code" });
      prevIndentedCode = true;
      prevBlank = false;
      pos = next;
      continue;
    }
    prevIndentedCode = false;

    // Link-reference "comments" such as [//]: # (hidden text).
    if (REF_COMMENT.test(line)) {
      flushPara();
      regions.push({ start: pos, end: lineEnd, kind: "comment", hidden: "link-comment" });
      prevBlank = false;
      pos = next;
      continue;
    }

    // Reference definitions with a title: the title is hidden, the rest is checked as prose.
    const refTitle = REF_TITLE.exec(line);
    if (refTitle) {
      flushPara();
      const title = refTitle[1] ?? "";
      const titleStart = pos + line.lastIndexOf(title);
      paragraphs.push([pos, titleStart]);
      regions.push({ start: titleStart, end: titleStart + title.length, kind: "comment", hidden: "link-title" });
      prevBlank = false;
      pos = next;
      continue;
    }

    // Raw <script>, <style> and <template> blocks run until the line holding the closing tag (or
    // the end of the file when it never closes, as in CommonMark).
    const raw = RAW_BLOCK.exec(line);
    if (raw) {
      flushPara();
      const tag = (raw[1] ?? "").toLowerCase();
      let finder = closeTags.get(tag);
      if (!finder) {
        finder = new RegexNextFinder(text, new RegExp(`</${tag}\\s*>`, "gi"));
        closeTags.set(tag, finder);
      }
      const close = finder.find(pos + raw[0].length);
      let end = text.length;
      let resume = text.length;
      if (close !== -1) {
        const e = text.indexOf("\n", close);
        end = e === -1 ? text.length : e;
        resume = e === -1 ? text.length : e + 1;
      }
      if (tag === "script") {
        const lang = SCRIPT_TYPE_LANG.find(([re]) => re.test(raw[2] ?? ""))?.[1] ?? (/\btype\s*=/i.test(raw[2] ?? "") && !/javascript|module/i.test(raw[2] ?? "") ? undefined : "js");
        regions.push({ start: pos, end, kind: "code", ...(lang ? { lang } : {}) });
      } else {
        regions.push({ start: pos, end, kind: "comment", hidden: tag === "style" ? "style" : "template" });
      }
      pos = resume;
      prevBlank = false;
      prevIndentedCode = false;
      continue;
    }

    // Multi-line HTML comments. Comments that close on the same line are left to the inline pass.
    const multi = findMultilineCommentOpen(line, pos, lineEnd, closeComment);
    if (multi) {
      const { open: absOpen, close } = multi;
      const blockLevel = text.slice(pos, absOpen).trim() === "";
      if (close === -1 && blockLevel) {
        // An unclosed block-level comment hides the rest of the document.
        if (absOpen > pos) {
          if (paraStart < 0) paraStart = pos;
          paraEnd = absOpen;
        }
        flushPara();
        regions.push({ start: absOpen, end: text.length, kind: "comment" });
        pos = text.length;
        continue;
      }
      if (close !== -1) {
        if (absOpen > pos) {
          if (paraStart < 0) paraStart = pos;
          paraEnd = absOpen;
        }
        flushPara();
        const end = close + 3;
        regions.push({ start: absOpen, end, kind: "comment" });
        // Resume on the line after the one holding "-->"; its tail is treated as prose.
        let tailEnd = text.indexOf("\n", end);
        if (tailEnd === -1) tailEnd = text.length;
        if (tailEnd > end && text.slice(end, tailEnd).trim() !== "") paragraphs.push([end, tailEnd]);
        pos = tailEnd + 1;
        prevBlank = false;
        continue;
      }
    }

    if (LIST_ITEM.test(line)) inList = true;
    else if (indent === 0 && prevBlank) inList = false;

    if (HEADING.test(line)) {
      flushPara();
      paragraphs.push([pos, lineEnd]);
    } else {
      if (paraStart < 0) paraStart = pos;
      paraEnd = lineEnd;
    }
    prevBlank = false;
    pos = next;
  }
  flushPara();

  for (const [s, e] of paragraphs) inlinePass(text, s, e, regions);
  regions.sort((a, b) => a.start - b.start);
  return { text, regions };
}

/** Like NextFinder, for a global regex: next match start at or after `from`, linear over calls. */
class RegexNextFinder {
  private readonly text: string;
  private readonly re: RegExp;
  private lastFrom = -1;
  private lastHit = -1;

  constructor(text: string, re: RegExp) {
    this.text = text;
    this.re = re;
  }

  find(from: number): number {
    if (this.lastFrom >= 0 && from >= this.lastFrom && (this.lastHit === -1 || this.lastHit >= from)) return this.lastHit;
    this.lastFrom = from;
    this.re.lastIndex = from;
    const m = this.re.exec(this.text);
    this.lastHit = m ? m.index : -1;
    return this.lastHit;
  }
}

/**
 * Find the first "<!--" on a line (outside an inline code span on that line) whose comment does
 * not close on the same line. Returns its absolute offset and the absolute offset of the closing
 * "-->" (or -1 when the comment never closes), or null when every comment on the line closes on it.
 */
function findMultilineCommentOpen(
  line: string,
  lineStart: number,
  lineEnd: number,
  closer: NextFinder,
): { open: number; close: number } | null {
  let from = 0;
  let ticks = 0;
  let tickScan = 0;
  for (;;) {
    const i = line.indexOf("<!--", from);
    if (i === -1) return null;
    for (; tickScan < i; tickScan++) if (line.charCodeAt(tickScan) === 96) ticks++;
    if (ticks % 2 === 1) {
      from = i + 4;
      continue;
    }
    const close = closer.find(lineStart + i + 4);
    if (close === -1 || close + 3 > lineEnd) return { open: lineStart + i, close };
    from = close - lineStart + 3;
  }
}

/** Find inline code spans and inline HTML comments inside one paragraph, in linear time. */
function inlinePass(text: string, start: number, end: number, out: Region[]): void {
  // Collect backtick runs.
  const runs: { pos: number; len: number }[] = [];
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) !== 96) continue;
    let j = i;
    while (j < end && text.charCodeAt(j) === 96) j++;
    runs.push({ pos: i, len: j - i });
    i = j - 1;
  }
  const byLen = new Map<number, number[]>();
  for (const r of runs) {
    const list = byLen.get(r.len);
    if (list) list.push(r.pos);
    else byLen.set(r.len, [r.pos]);
  }
  const ptr = new Map<number, number>();
  const nextRun = (len: number, after: number): number => {
    const list = byLen.get(len);
    if (!list) return -1;
    let k = ptr.get(len) ?? 0;
    while (k < list.length && (list[k] ?? 0) <= after) k++;
    ptr.set(len, k);
    return k < list.length ? (list[k] ?? -1) : -1;
  };

  const para = text.slice(start, end);
  const closeComment = new NextFinder(para, "-->");
  let runIdx = 0;
  let cursor = start;
  let com = para.indexOf("<!--");
  if (com !== -1) com += start;
  let noMoreComments = com === -1;
  while (cursor < end) {
    while (runIdx < runs.length && (runs[runIdx]?.pos ?? 0) < cursor) runIdx++;
    if (!noMoreComments && com < cursor) {
      const c2 = para.indexOf("<!--", cursor - start);
      if (c2 === -1) noMoreComments = true;
      else com = c2 + start;
    }
    const run = runs[runIdx];
    const useCom = !noMoreComments && (!run || com < run.pos);
    if (!run && !useCom) break;
    if (!useCom && run) {
      const close = nextRun(run.len, run.pos);
      if (close !== -1) {
        out.push({ start: run.pos, end: close + run.len, kind: "inline-code" });
        cursor = close + run.len;
      } else {
        cursor = run.pos + run.len;
      }
      runIdx++;
      continue;
    }
    const c = closeComment.find(com - start + 4);
    if (c === -1) {
      // An unclosed inline comment is literal text, and no later "<!--" in this paragraph can close.
      noMoreComments = true;
      continue;
    }
    out.push({ start: com, end: start + c + 3, kind: "comment" });
    cursor = start + c + 3;
  }
}

/** Binary-search lookup of the region holding an offset. */
export class RegionIndex {
  private readonly regions: Region[];

  constructor(regions: Region[]) {
    this.regions = regions;
  }

  at(offset: number): Region | null {
    const rs = this.regions;
    let lo = 0;
    let hi = rs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = rs[mid];
      if (!r) break;
      if (offset < r.start) hi = mid - 1;
      else if (offset >= r.end) lo = mid + 1;
      else return r;
    }
    return null;
  }

  kindAt(offset: number): RegionKind {
    return this.at(offset)?.kind ?? "prose";
  }

  /** Regions overlapping [start, end). */
  overlapping(start: number, end: number): Region[] {
    return this.regions.filter((r) => r.start < end && r.end > start);
  }

  all(): readonly Region[] {
    return this.regions;
  }
}

export interface MdLink {
  /** Raw target as written (before URL-decoding and anchor stripping). */
  target: string;
  /** Offset of the target in the text. */
  offset: number;
  kind: "link" | "image" | "definition" | "html";
}

// The label excludes "[" so a run of "[[[[" cannot make every position scan 500 characters; the
// cost is that the outer link of a nested image-link ([![img](a)](b)) is not seen.
const INLINE_LINK = /(!?)\[(?:[^[\]\n\\]|\\.){0,500}\]\(\s*(<[^>\n]{0,1000}>|[^\s()]{0,2000})(?:\s+(?:"[^"\n]{0,500}"|'[^'\n]{0,500}'))?\s*\)/g;
const REF_DEF = /^ {0,3}\[(?:[^\]\n\\]|\\.){1,500}\]:[ \t]*(<[^>\n]{0,1000}>|\S{1,2000})/gm;
const HTML_ATTR = /<(?:a|img|link|script|source|iframe)\b[^<>\n]{0,300}?\b(?:href|src)\s*=\s*("[^"\n]{0,2000}"|'[^'\n]{0,2000}'|[^\s>]{1,2000})/gi;

/** Links, images, reference definitions and HTML href/src targets in prose (not in code or comments). */
export function extractLinks(seg: Segmented): MdLink[] {
  const idx = new RegionIndex(seg.regions);
  const out: MdLink[] = [];
  const text = seg.text;
  const keep = (offset: number): boolean => {
    const k = idx.kindAt(offset);
    return k === "prose";
  };
  INLINE_LINK.lastIndex = 0;
  for (let m = INLINE_LINK.exec(text); m; m = INLINE_LINK.exec(text)) {
    if (!keep(m.index)) continue;
    let target = m[2] ?? "";
    const offset = m.index + m[0].indexOf(target, m[0].indexOf("]("));
    if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
    if (target) out.push({ target, offset, kind: m[1] ? "image" : "link" });
  }
  REF_DEF.lastIndex = 0;
  for (let m = REF_DEF.exec(text); m; m = REF_DEF.exec(text)) {
    if (!keep(m.index)) continue;
    let target = m[1] ?? "";
    const offset = m.index + m[0].lastIndexOf(target);
    if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
    if (target === "#" || target === "") continue;
    out.push({ target, offset, kind: "definition" });
  }
  HTML_ATTR.lastIndex = 0;
  let htmlBudget = 20000;
  for (let m = HTML_ATTR.exec(text); m && htmlBudget-- > 0; m = HTML_ATTR.exec(text)) {
    if (!keep(m.index)) continue;
    let target = m[1] ?? "";
    const offset = m.index + m[0].lastIndexOf(target);
    if ((target.startsWith('"') && target.endsWith('"')) || (target.startsWith("'") && target.endsWith("'"))) {
      target = target.slice(1, -1);
    }
    if (target) out.push({ target, offset, kind: "html" });
  }
  out.sort((a, b) => a.offset - b.offset);
  return out;
}
