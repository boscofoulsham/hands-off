// Reads skill folders from disk into ParsedSkill objects. Never follows symlinks and never throws
// on bad content: problems are recorded in parseErrors so lint rules can report them.
import { lstatSync, readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, relative, sep, basename, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { ParsedSkill, SkillFile } from "../types.ts";

const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_FILES = 2000;
/** Most directory entries of any kind (files, folders, links) the walk visits. */
const MAX_ENTRIES = 20000;
/** Deepest folder the walk descends into (the skill folder is depth 0). */
const MAX_DEPTH = 32;
/** Most per-entry read errors recorded one by one; the rest are counted. */
const MAX_ENTRY_ERRORS = 50;
/** Folders the spec defines, listed before any other folder so padding cannot push them out. */
const PRIORITY_DIRS = ["scripts", "references", "assets"];

/**
 * Parse errors that mean part of the skill was not read. Lint reports them as lint/parse-error and
 * the scanner as scan/skill-incomplete, both errors.
 */
export const INCOMPLETE_PREFIXES = ["cannot read ", "more than ", "folders nested deeper than ", "further read errors"] as const;

export function isIncompleteParseError(e: string): boolean {
  return INCOMPLETE_PREFIXES.some((p) => e.startsWith(p));
}

/** Split SKILL.md into frontmatter text and body. Frontmatter must start on line 1 with "---". */
export function splitFrontmatter(raw: string): { fm: string | null; body: string; bodyStartLine: number } {
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  // LF, CRLF and lone CR all end a line, matching how the scanner numbers lines.
  const lines = text.split(/\r\n|\r|\n/);
  if (lines[0]?.trim() !== "---") return { fm: null, body: text, bodyStartLine: 1 };
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === "---") {
      return { fm: lines.slice(1, i).join("\n"), body: lines.slice(i + 1).join("\n"), bodyStartLine: i + 2 };
    }
  }
  return { fm: null, body: text, bodyStartLine: 1 };
}

function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function errMessage(e: unknown): string {
  const err = e as NodeJS.ErrnoException;
  return err?.code ?? (err?.message ?? String(e)).split("\n")[0] ?? "error";
}

interface WalkState {
  base: string;
  files: SkillFile[];
  symlinks: string[];
  errors: string[];
  entries: number;
  entryErrors: number;
  capped: boolean;
}

function entryError(st: WalkState, what: string): void {
  st.entryErrors++;
  if (st.entryErrors <= MAX_ENTRY_ERRORS) st.errors.push(what);
}

function relPath(st: WalkState, abs: string): string {
  return relative(st.base, abs).split(sep).join("/") || ".";
}

/** Record one entry; returns a folder to descend into, or null. Never throws. */
function visit(st: WalkState, abs: string, depth: number): string | null {
  const rel = relPath(st, abs);
  if (++st.entries > MAX_ENTRIES) {
    if (!st.capped) st.errors.push(`more than ${MAX_ENTRIES} entries; stopped listing`);
    st.capped = true;
    return null;
  }
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(abs);
  } catch (e) {
    entryError(st, `cannot read ${rel}: ${errMessage(e)}`);
    return null;
  }
  if (info.isSymbolicLink()) {
    st.symlinks.push(rel);
    return null;
  }
  if (info.isDirectory()) {
    if (depth >= MAX_DEPTH) {
      entryError(st, `folders nested deeper than ${MAX_DEPTH} levels; not listed: ${rel}`);
      return null;
    }
    return abs;
  }
  if (!info.isFile()) return null;
  if (st.files.length >= MAX_FILES) {
    if (!st.capped) st.errors.push(`more than ${MAX_FILES} files; stopped listing`);
    st.capped = true;
    return null;
  }
  let text: string | null = null;
  if (info.size <= MAX_TEXT_BYTES) {
    try {
      const buf = readFileSync(abs);
      text = isBinary(buf) ? null : buf.toString("utf8");
    } catch (e) {
      entryError(st, `cannot read file ${rel}: ${errMessage(e)}`);
    }
  }
  st.files.push({ path: rel, bytes: info.size, text });
  return null;
}

function listDir(st: WalkState, dir: string): string[] | null {
  try {
    return readdirSync(dir).sort();
  } catch (e) {
    entryError(st, `cannot read directory ${relPath(st, dir)}: ${errMessage(e)}`);
    return null;
  }
}

/**
 * Breadth-first walk. SKILL.md is listed first, then the other top-level files, then the spec
 * folders (scripts/, references/, assets/), then everything else level by level, so no amount of
 * padding in another folder can push SKILL.md or scripts/ past the file cap. No recursion, so
 * deep nesting cannot overflow the stack, and every filesystem call is guarded.
 */
function walk(root: string, st: WalkState): void {
  const top = listDir(st, root);
  if (!top) return;
  const ordered = [...top.filter((n) => n === "SKILL.md"), ...top.filter((n) => n !== "SKILL.md")];
  let queue: string[] = [];
  const later: string[] = [];
  for (const name of ordered) {
    if (st.capped) break;
    const sub = visit(st, join(root, name), 1);
    if (sub) (PRIORITY_DIRS.includes(name) ? queue : later).push(sub);
  }
  queue.sort((a, b) => PRIORITY_DIRS.indexOf(basename(a)) - PRIORITY_DIRS.indexOf(basename(b)));
  queue.push(...later);
  let depth = 1;
  while (queue.length && !st.capped) {
    const next: string[] = [];
    for (const dir of queue) {
      if (st.capped) break;
      const names = listDir(st, dir);
      if (!names) continue;
      for (const name of names) {
        if (st.capped) break;
        const sub = visit(st, join(dir, name), depth + 1);
        if (sub) next.push(sub);
      }
    }
    queue = next;
    depth++;
  }
  if (st.entryErrors > MAX_ENTRY_ERRORS) st.errors.push(`further read errors: ${st.entryErrors - MAX_ENTRY_ERRORS} more not listed`);
}

/** Parse one skill folder. `root` is used only to make file paths in findings relative. */
export function parseSkill(dir: string, root: string = resolve(dir, "..")): ParsedSkill {
  const absDir = resolve(dir);
  const files: SkillFile[] = [];
  const symlinks: string[] = [];
  const parseErrors: string[] = [];
  walk(absDir, { base: absDir, files, symlinks, errors: parseErrors, entries: 0, entryErrors: 0, capped: false });
  files.sort((a, b) => a.path.localeCompare(b.path));
  symlinks.sort((a, b) => a.localeCompare(b));

  const skillMd = files.find((f) => f.path === "SKILL.md");
  const raw = skillMd?.text ?? "";
  if (!skillMd) parseErrors.push("SKILL.md not found");

  const { fm, body, bodyStartLine } = splitFrontmatter(raw);
  let frontmatter: Record<string, unknown> | null = null;
  if (skillMd && fm === null) parseErrors.push("SKILL.md has no YAML frontmatter between --- lines at the top");
  if (fm !== null) {
    try {
      const parsed: unknown = parseYaml(fm, { uniqueKeys: true });
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) frontmatter = parsed as Record<string, unknown>;
      else parseErrors.push("frontmatter is not a YAML mapping");
    } catch (e) {
      parseErrors.push(`frontmatter is not valid YAML: ${(e as Error).message.split("\n")[0]}`);
    }
  }

  return {
    dir: absDir,
    folderName: basename(absDir),
    skillMdPath: relative(resolve(root), join(absDir, "SKILL.md")).split(sep).join("/"),
    raw,
    frontmatter,
    body,
    bodyStartLine,
    files,
    symlinks,
    parseErrors,
  };
}

/**
 * Find skill folders under a root. A folder counts as a skill if it holds SKILL.md. If the root
 * itself holds SKILL.md it is the only skill. Otherwise every direct child folder with a SKILL.md
 * is a skill, and so is every child folder that has no SKILL.md but sits alongside skills (so a
 * missing SKILL.md is reported rather than silently ignored) when `strict` is true.
 *
 * A child that is a symbolic link is never returned, by design: following it would read whatever
 * it points at. lint (lint/symlink) and scan (scan/skill-incomplete) report each one as an error
 * through symlinkedSkillFolders, so it is never skipped silently.
 */
export function findSkillDirs(root: string, strict = false): string[] {
  const abs = resolve(root);
  try {
    if (!existsSync(abs) || !statSync(abs).isDirectory()) return [];
  } catch {
    return [];
  }
  if (existsSync(join(abs, "SKILL.md"))) return [abs];
  let names: string[];
  try {
    names = readdirSync(abs).sort();
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const child = join(abs, name);
    try {
      if (!lstatSync(child).isDirectory()) continue;
    } catch {
      // A child that cannot be inspected is still listed in strict mode, so parseSkill reports it.
      if (strict) out.push(child);
      continue;
    }
    if (existsSync(join(child, "SKILL.md")) || strict) out.push(child);
  }
  return out;
}

/** Parse every skill under a root. */
export function loadSkills(root: string, strict = false): ParsedSkill[] {
  return findSkillDirs(root, strict).map((d) => parseSkill(d, root));
}
