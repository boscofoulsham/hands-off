// File-reference rules: links and backtick paths in SKILL.md resolve inside the skill, are
// relative, do not escape with .., stay one level deep, and long reference files have a contents
// list.

import type { Finding, ParsedSkill } from "../../types.ts";
import { extractLinks, segmentMarkdown, RegionIndex, type Segmented } from "../../scan/markdown.ts";
import { LineIndex } from "../../scan/text.ts";
import { BEST, SKILL_CREATOR, SPEC, dirOf, finding, normalizeRel, relFile, type LintRule } from "../util.ts";

export type RefKind = "link" | "image" | "definition" | "html" | "backtick" | "prose-path";

export interface FileRef {
  /** Skill-relative path of the file holding the reference. */
  from: string;
  target: string;
  offset: number;
  kind: RefKind;
  line: number;
  column: number;
}

const MD_EXT = /\.(?:md|markdown|mdx)$/i;
/** References checked per file; beyond this a file is not a skill document but generated data. */
export const MAX_REFS_PER_FILE = 5000;
const SKILL_DIRS = new Set(["scripts", "references", "assets"]);

function segmentFor(skill: ParsedSkill, path: string, text: string): Segmented {
  let bodyStart = 0;
  if (path === "SKILL.md" && skill.frontmatter !== null && skill.bodyStartLine > 1) {
    bodyStart = new LineIndex(text).lineStart(skill.bodyStartLine);
  }
  return segmentMarkdown(text, bodyStart);
}

function topDirs(skill: ParsedSkill): Set<string> {
  const s = new Set<string>(SKILL_DIRS);
  for (const f of skill.files) {
    const i = f.path.indexOf("/");
    if (i > 0) s.add(f.path.slice(0, i));
  }
  return s;
}

const TOKEN_TRIM = /^[("'[<]+|[)"'\]>,;:.!?]+$/g;
const PATHISH = /^(?:\.{1,2}\/|\/|~\/)?[\w@.+-]+(?:\/[\w@.+-]*)*$/;
const PLACEHOLDER = /[<>{}*$…|]|\bpath\/to\b|^(?:PATH|FILE|DIR)$/;
const PROSE_PATH = /(?<![\w./~-])(?:\.\/)?(?:scripts|references|assets)\/[\w./-]*\w\.\w{1,8}(?![\w/-])/g;

/** Collect file references in one Markdown file. Backtick and prose paths only for SKILL.md. */
export function collectRefs(skill: ParsedSkill, path: string, text: string): FileRef[] {
  const seg = segmentFor(skill, path, text);
  const lines = new LineIndex(text);
  const out: FileRef[] = [];
  const push = (target: string, offset: number, kind: RefKind): void => {
    if (out.length >= MAX_REFS_PER_FILE) return;
    const p = lines.pos(offset);
    out.push({ from: path, target, offset, kind, line: p.line, column: p.column });
  };
  const linkOffsets = new Set<number>();
  for (const l of extractLinks(seg)) {
    linkOffsets.add(l.offset);
    push(l.target, l.offset, l.kind);
  }
  if (path !== "SKILL.md") return out;

  const dirs = topDirs(skill);
  const idx = new RegionIndex(seg.regions);
  for (const r of seg.regions) {
    const shellish = r.kind === "inline-code" || (r.kind === "code" && (!r.lang || /^(?:sh|bash|shell|zsh|console|terminal|text|plain)$/.test(r.lang)));
    if (!shellish) continue;
    const body = text.slice(r.start, r.end);
    const tokRe = /[^\s`]+/g;
    for (let m = tokRe.exec(body); m; m = tokRe.exec(body)) {
      if (r.kind === "code" && m.index === 0 && /^`{3,}|^~{3,}/.test(m[0])) continue;
      const tok = m[0].replace(TOKEN_TRIM, "");
      if (!tok || PLACEHOLDER.test(tok) || !PATHISH.test(tok) || !tok.includes("/")) continue;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(tok)) continue;
      const offset = r.start + m.index + m[0].indexOf(tok);
      const first = tok.replace(/^\.\//, "").split("/")[0] ?? "";
      if (tok.startsWith("../")) push(tok, offset, "backtick");
      else if (tok.startsWith("/") || tok.startsWith("~/")) {
        if (/\/(?:scripts|references|assets)\/[^/]+/.test(tok)) push(tok, offset, "backtick");
      } else if (dirs.has(first)) push(tok, offset, "backtick");
    }
  }
  PROSE_PATH.lastIndex = 0;
  for (let m = PROSE_PATH.exec(text); m; m = PROSE_PATH.exec(text)) {
    if (idx.kindAt(m.index) !== "prose") continue;
    // Skip the target of a Markdown link, which is already checked as a link.
    if (linkOffsets.has(m.index) || linkOffsets.has(m.index - 2)) continue;
    push(m[0], m.index, "prose-path");
  }
  return out;
}

export type RefProblem =
  | { kind: "skip" }
  | { kind: "ok"; path: string }
  | { kind: "absolute" }
  | { kind: "escapes" }
  | { kind: "missing"; path: string; caseHint?: string }
  | { kind: "symlink"; path: string };

/** Resolve a reference against the skill's file list. */
export function resolveRef(skill: ParsedSkill, ref: FileRef): RefProblem & { backslash?: boolean } {
  let t = ref.target.trim();
  if (!t || t.startsWith("#")) return { kind: "skip" };
  if (/^file:/i.test(t)) return { kind: "absolute" };
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[A-Za-z]:[\\/]/.test(t)) return { kind: "skip" };
  if (/^\/\//.test(t)) return { kind: "skip" }; // protocol-relative URL
  t = t.replace(/[?#].*$/, "");
  if (!t) return { kind: "skip" };
  try {
    t = decodeURI(t);
  } catch {
    /* keep raw */
  }
  const backslash = t.includes("\\");
  if (backslash) t = t.replace(/\\/g, "/");
  if (/^(?:\/|~|[A-Za-z]:\/)/.test(t)) return { kind: "absolute", backslash };
  const base = ref.kind === "backtick" || ref.kind === "prose-path" ? "" : dirOf(ref.from);
  const { path, escapes } = normalizeRel(base, t);
  if (escapes) return { kind: "escapes", backslash };
  if (path === "") return { kind: "ok", path };
  if (skill.symlinks.some((s) => path === s || path.startsWith(`${s}/`))) return { kind: "symlink", path, backslash };
  const exists = skill.files.some((f) => f.path === path || f.path.startsWith(`${path}/`));
  if (exists) return { kind: "ok", path, backslash };
  const lower = path.toLowerCase();
  const ci = skill.files.find((f) => f.path.toLowerCase() === lower || f.path.toLowerCase().startsWith(`${lower}/`));
  return { kind: "missing", path, backslash, ...(ci ? { caseHint: ci.path.slice(0, path.length) } : {}) };
}

function markdownFiles(skill: ParsedSkill): { path: string; text: string }[] {
  return skill.files.filter((f) => MD_EXT.test(f.path) && f.text !== null).map((f) => ({ path: f.path, text: f.text ?? "" }));
}

interface Checked {
  ref: FileRef;
  res: ReturnType<typeof resolveRef>;
}

/** All references in all Markdown files, resolved; memoised per skill object. */
const cache = new WeakMap<ParsedSkill, Checked[]>();
export function allRefs(skill: ParsedSkill): Checked[] {
  const hit = cache.get(skill);
  if (hit) return hit;
  const out: Checked[] = [];
  for (const f of markdownFiles(skill)) {
    const text = f.path === "SKILL.md" ? skill.raw : f.text;
    for (const ref of collectRefs(skill, f.path, text)) out.push({ ref, res: resolveRef(skill, ref) });
  }
  cache.set(skill, out);
  return out;
}

function show(ref: FileRef): string {
  return ref.kind === "backtick" ? `\`${ref.target}\`` : ref.kind === "prose-path" ? ref.target : `(${ref.target})`;
}

export const linkBroken: LintRule = {
  id: "lint/link-broken",
  description: "Relative link or backtick file reference does not resolve to a file in the skill",
  defaultSeverity: "error",
  rationale:
    "Files load only when referenced by relative path, so a broken reference is an instruction the agent cannot follow. Case matters: a reference that works on macOS can break on Linux.",
  source: SPEC,
  check(skill, root) {
    return allRefs(skill)
      .filter((c) => c.res.kind === "missing")
      .map(({ ref, res }) =>
        finding(
          this,
          skill,
          relFile(skill, root, ref.from),
          `${show(ref)} does not resolve to a file in the skill${res.kind === "missing" && res.caseHint ? ` (did you mean "${res.caseHint}"? file names are case-sensitive)` : ""}`,
          { line: ref.line, column: ref.column },
        ),
      );
  },
};

export const linkAbsolute: LintRule = {
  id: "lint/link-absolute",
  description: "File reference uses an absolute path",
  defaultSeverity: "error",
  rationale: 'The spec says to "use relative paths from the skill root"; absolute paths break as soon as the skill is installed anywhere else.',
  source: SPEC,
  check(skill, root) {
    return allRefs(skill)
      .filter((c) => c.res.kind === "absolute")
      .map(({ ref }) => finding(this, skill, relFile(skill, root, ref.from), `${show(ref)} is an absolute path; use a path relative to the skill folder`, { line: ref.line, column: ref.column }));
  },
};

export const linkEscapes: LintRule = {
  id: "lint/link-escapes-skill",
  description: "File reference climbs out of the skill folder with ..",
  defaultSeverity: "error",
  rationale: "A skill is installed and shipped as one folder; anything outside it is not there after install, and reaching outside is a path-traversal smell.",
  source: SPEC,
  check(skill, root) {
    return allRefs(skill)
      .filter((c) => c.res.kind === "escapes")
      .map(({ ref }) => finding(this, skill, relFile(skill, root, ref.from), `${show(ref)} points outside the skill folder`, { line: ref.line, column: ref.column }));
  },
};

export const linkBackslash: LintRule = {
  id: "lint/link-backslash",
  description: "File reference uses Windows backslashes",
  defaultSeverity: "warning",
  rationale: "Best practices ask for forward slashes in file paths; backslashes fail on Unix-like systems.",
  source: BEST,
  check(skill, root) {
    return allRefs(skill)
      .filter((c) => c.res.backslash)
      .map(({ ref }) => finding(this, skill, relFile(skill, root, ref.from), `${show(ref)} uses backslashes; use forward slashes`, { line: ref.line, column: ref.column }));
  },
};

export const referenceDepth: LintRule = {
  id: "lint/reference-depth",
  description: "A file referenced from SKILL.md links on to further files (more than one level deep)",
  defaultSeverity: "warning",
  rationale:
    "Spec and best practices: keep file references one level deep from SKILL.md; Claude may only partially read nested references. Links back to SKILL.md and to files SKILL.md also references are fine.",
  source: `${SPEC} ; ${BEST}`,
  check(skill, root) {
    const refs = allRefs(skill);
    const direct = new Set(refs.filter((c) => c.ref.from === "SKILL.md" && c.res.kind === "ok").map((c) => (c.res as { path: string }).path));
    const out: Finding[] = [];
    for (const c of refs) {
      if (c.ref.from === "SKILL.md" || !direct.has(c.ref.from) || c.res.kind !== "ok") continue;
      const target = c.res.path;
      if (target === "SKILL.md" || target === "" || target === c.ref.from || direct.has(target)) continue;
      out.push(
        finding(this, skill, relFile(skill, root, c.ref.from), `links on to ${target}, which SKILL.md does not reference directly; keep references one level deep`, {
          line: c.ref.line,
          column: c.ref.column,
        }),
      );
    }
    return out;
  },
};

export const TOC_THRESHOLD = 100;
const TOC_HEADING = /^#{1,6}\s*(?:table of contents|contents|toc|on this page|index)\b/im;
const ANCHOR_LINK = /\]\(#[^)\s]+\)/g;

export const referenceToc: LintRule = {
  id: "lint/reference-toc",
  description: `Reference file over ${TOC_THRESHOLD} lines without a table of contents`,
  defaultSeverity: "info",
  rationale: "Best practices: reference files longer than 100 lines should start with a table of contents so a partial read still shows what is there (skill-creator uses 300 lines).",
  source: `${BEST} ; ${SKILL_CREATOR}`,
  check(skill, root) {
    const out: Finding[] = [];
    for (const f of markdownFiles(skill)) {
      if (f.path === "SKILL.md") continue;
      const lines = f.text.replace(/\s+$/, "").split(/\r?\n/);
      if (lines.length <= TOC_THRESHOLD) continue;
      const head = lines.slice(0, 60).join("\n");
      if (TOC_HEADING.test(head) || (head.match(ANCHOR_LINK)?.length ?? 0) >= 3) continue;
      out.push(finding(this, skill, relFile(skill, root, f.path), `${lines.length} lines and no table of contents near the top`, { line: 1 }));
    }
    return out;
  },
};

export const LINK_RULES: LintRule[] = [linkBroken, linkAbsolute, linkEscapes, linkBackslash, referenceDepth, referenceToc];
