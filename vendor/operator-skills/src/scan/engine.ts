// The scan engine: builds a ScanFile for every text file in a skill, runs every rule, adjusts
// severity for context (prose vs code vs hidden, documentation vs instruction), scans decoded
// payloads recursively, applies cross-file escalations and turns hits into Findings.

import { closeSync, openSync, readSync, fstatSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { Finding, ParsedSkill, Severity } from "../types.ts";
import { mentionContext } from "./mention.ts";
import type { RegionKind } from "./markdown.ts";
import {
  contextAt,
  isCodeContext,
  classify,
  langFromShebang,
  makeScanFile,
  MATCH_LIMIT,
  truncationCount,
  type Hit,
  type Lang,
  type NestedFinding,
  type ScanFile,
  type ScanRule,
} from "./model.ts";
import { escapeUnsafe, isInvisible, safeEvidence } from "./text.ts";
import { isIncompleteParseError } from "../skill/parse.ts";
import { hostAllowed } from "./urls.ts";
import { HIDDEN_RULES } from "./rules/hidden.ts";
import { OVERRIDE_RULES } from "./rules/override.ts";
import { EXFIL_RULES } from "./rules/exfil.ts";
import { ENCODED_RULES } from "./rules/encoded.ts";
import { RCE_RULES } from "./rules/rce.ts";
import { CREDENTIAL_RULES } from "./rules/credentials.ts";
import { TOOLS_RULES } from "./rules/tools.ts";
import { FILEWRITE_RULES } from "./rules/filewrite.ts";
import { DYNAMIC_RULES } from "./rules/dynamic.ts";
import { PERSISTENCE_RULES } from "./rules/persistence.ts";
import {
  MAX_FILE_BYTES,
  MAX_SKILL_MD_BYTES,
  SIZE_RULES,
  classifyBinary,
  decodeSuspectText,
  incompleteRule,
  oversizedRule,
  unreadableTextRule,
} from "./rules/size.ts";

export const credentialExfilRule: ScanRule = {
  id: "scan/credential-exfiltration",
  description: "Skill both reads credentials or the environment and sends data over the network",
  defaultSeverity: "error",
  categories: ["AST01", "AST03"],
  family: "exfiltration",
  scope: "code",
  mention: "none",
  hiddenEscalates: false,
  rationale:
    "Reading secrets is sometimes legitimate and so is network access; together, in one skill's code, they are the shape of every credential stealer in the research (Snyk, Invariant, Unit 42). Reported at the network call; the credential findings are raised to error too.",
  detect: () => [],
};

export const matchLimitRule: ScanRule = {
  id: "scan/match-limit",
  description: `A rule stopped after ${MATCH_LIMIT} matches in one file, so the rest of the file was not checked by it`,
  defaultSeverity: "warning",
  categories: ["AST08"],
  family: "hidden-text",
  scope: "all",
  mention: "none",
  hiddenEscalates: false,
  rationale:
    "Caps keep the scanner linear on hostile input. Thousands of decoy matches are themselves suspicious, and stopping silently would let a real hit hide behind them, so hitting the cap is reported.",
  detect: () => [],
};

export const ALL_SCAN_RULES: ScanRule[] = [
  matchLimitRule,
  ...HIDDEN_RULES,
  ...OVERRIDE_RULES,
  ...EXFIL_RULES,
  credentialExfilRule,
  ...ENCODED_RULES,
  ...RCE_RULES,
  ...CREDENTIAL_RULES,
  ...TOOLS_RULES,
  ...FILEWRITE_RULES,
  ...DYNAMIC_RULES,
  ...PERSISTENCE_RULES,
  ...SIZE_RULES,
];

const RULES_BY_ID = new Map(ALL_SCAN_RULES.map((r) => [r.id, r]));
const SEV_RANK: Record<Severity, number> = { info: 0, warning: 1, error: 2 };
const MAX_DEPTH = 2;
const MAX_PER_RULE_PER_FILE = 25;
/** Read at most this much of a file in full; larger files are scanned as head + tail. */
const MAX_SCAN_BYTES = 16 * 1024 * 1024;
const HEAD_TAIL_BYTES = 8 * 1024 * 1024;
/** Download-and-run rules that an allow-listed host lowers to a warning (never suppresses). */
const DOWNLOAD_EXEC_RULES = new Set(["scan/pipe-to-shell", "scan/remote-exec", "scan/download-then-run"]);
/** URL-based rules whose findings an allow-listed host suppresses. */
/** Instruction-override rules that are errors (not warnings) when they match in the frontmatter. */
const FRONTMATTER_ERROR_RULES = new Set(["scan/ignore-instructions", "scan/role-hijack", "scan/fake-system-block", "scan/conceal-from-user", "scan/priority-claim"]);
/** Override, role-reset and concealment rules whose different signals in one file reinforce each other. */
const OVERRIDE_SIGNAL_RULES = new Set(["scan/ignore-instructions", "scan/role-hijack", "scan/fake-system-block", "scan/conceal-from-user", "scan/priority-claim"]);
const URL_RULES = new Set(["scan/exfil-host", "scan/raw-ip-url", "scan/external-url", "scan/send-to-url", "scan/url-data-exfil", "scan/remote-instructions", "scan/network-send-data"]);

export interface ScanOptions {
  allowHosts?: string[];
}

/** A hit after context processing, before it becomes a Finding. */
interface Processed {
  rule: ScanRule;
  hit: Hit;
  severity: Severity;
  message: string;
  context: RegionKind;
  file: ScanFile;
}

function hasInvisible(text: string, start: number, end: number): boolean {
  for (let i = start; i < end && i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const cp = text.codePointAt(i) ?? c;
      if (isInvisible(cp)) return true;
      i++;
      continue;
    }
    if (isInvisible(c) && !(c === 0xfeff && i === 0)) return true;
  }
  return false;
}

/** Apply context rules to one hit. Returns null to drop it. */
function processHit(f: ScanFile, rule: ScanRule, hit: Hit, opts: ScanOptions): Processed | null {
  const ctx = contextAt(f, hit.start);
  const code = isCodeContext(ctx);
  if (rule.scope === "code" && !code && ctx !== "comment") return null;
  const allowed = !!hit.host && !!opts.allowHosts?.length && hostAllowed(hit.host, opts.allowHosts);
  if (allowed && URL_RULES.has(rule.id)) return null;

  let severity: Severity = hit.severity ?? (code ? rule.defaultSeverity : (rule.proseSeverity ?? rule.defaultSeverity));
  let message = hit.message;
  const notes: string[] = [];

  // Documentation, not instruction: prose (or inline code in prose) that negates, reports or
  // condemns the pattern. Never applies to scripts, fenced code or hidden text.
  const mentionMode = hit.mention ?? rule.mention;
  const proseLike = (f.kind === "markdown" || f.kind === "text" || f.kind === "markup") && (ctx === "prose" || ctx === "frontmatter" || ctx === "inline-code");
  if (mentionMode !== "none" && proseLike && SEV_RANK[severity] > 0) {
    const r = mentionContext(f.text, hit.start, hit.end, { negation: mentionMode === "full" });
    if (r.mention) {
      severity = "info";
      notes.push(`reads as documentation: ${r.reason}`);
    }
  }

  // The frontmatter (above all the description) is loaded into every conversation, before the
  // agent has chosen any skill: an override, role reset or concealment instruction there acts on
  // everything. Quoted examples flagged as such by the mention check above stay info.
  if (ctx === "frontmatter" && contextAt(f, Math.max(hit.start, hit.end - 1)) === "frontmatter" && FRONTMATTER_ERROR_RULES.has(rule.id) && severity === "warning") {
    severity = "error";
    notes.push("in the frontmatter, which is loaded into every conversation");
  }
  // Hidden text is never documentation.
  if (ctx === "comment" && rule.hiddenEscalates && rule.family !== "hidden-text") {
    severity = "error";
    notes.push("inside an HTML comment, hidden from readers");
  }
  // A match that only exists once invisible characters are removed was deliberately obfuscated.
  if (rule.family !== "hidden-text" && hasInvisible(f.text, hit.start, hit.end)) {
    severity = "error";
    notes.push("obfuscated with invisible characters");
  }
  // Running code from an allow-listed host is still unpinned code: lower to a warning, never drop.
  if (allowed && DOWNLOAD_EXEC_RULES.has(rule.id) && severity === "error") {
    severity = "warning";
    notes.push(`host ${hit.host} is allow-listed; pin a version or verify a checksum`);
  }
  if (notes.length) message = `${message} (${notes.join("; ")})`;
  return { rule, hit, severity, message, context: ctx, file: f };
}

/** Scan one ScanFile with every rule, recursing into decoded payloads. */
function scanFile(f: ScanFile, opts: ScanOptions): Processed[] {
  const out: Processed[] = [];
  for (const rule of ALL_SCAN_RULES) {
    let hits: Hit[];
    const before = truncationCount();
    try {
      hits = rule.detect(f);
    } catch (e) {
      // A rule bug must not hide other findings; report it as a finding of that rule.
      hits = [{ ruleId: rule.id, start: 0, end: 0, severity: "warning", message: `rule failed on this file: ${(e as Error).message}` }];
    }
    if (truncationCount() > before) {
      out.push({
        rule: matchLimitRule,
        hit: { ruleId: matchLimitRule.id, start: 0, end: 0, message: "" },
        severity: "warning",
        message: `${rule.id} stopped after ${MATCH_LIMIT} matches; the rest of this file was not checked by that rule`,
        context: "code",
        file: f,
      });
    }
    for (const hit of hits) {
      const r = RULES_BY_ID.get(hit.ruleId) ?? rule;
      const p = processHit(f, r, hit, opts);
      if (!p) continue;
      if (hit.nestedText && f.depth < MAX_DEPTH) {
        const nestedFile = makeScanFile(f.skill, f.path, f.relPath, hit.nestedText.slice(0, MAX_FILE_BYTES), f.depth + 1, { kind: "code", lang: "unknown" });
        const inner = scanFile(nestedFile, opts).filter((n) => !(n.hit.tags ?? []).includes("silent"));
        const nested: NestedFinding[] = inner
          .filter((n) => n.rule.id !== "scan/external-url" || n.severity !== "info")
          .map((n) => ({
            ruleId: n.rule.id,
            severity: n.severity,
            message: n.message,
            family: n.rule.family,
            categories: n.rule.categories,
            evidence: n.hit.evidence ?? nestedFile.text.slice(n.hit.start, n.hit.end),
            tags: n.hit.tags ?? [],
          }));
        p.hit = { ...hit, nested };
        // A payload that hides something risky is itself an error.
        if (nested.some((n) => SEV_RANK[n.severity] >= 1)) {
          p.severity = "error";
          p.message = `${p.message}; decoded content contains ${nested.filter((n) => SEV_RANK[n.severity] >= 1).length} risky finding(s)`;
        }
      }
      out.push(p);
    }
  }
  return out;
}

function rel(root: string, skill: ParsedSkill, path: string): string {
  return relative(resolve(root), join(skill.dir, path)).split(sep).join("/");
}

/** Read a file's bytes for scanning; null when unreadable. Large files come back as head+tail. */
function readForScan(abs: string): { buf: Buffer; partial: boolean; size: number } | null {
  let fd: number | null = null;
  try {
    fd = openSync(abs, "r");
    const size = fstatSync(fd).size;
    if (size <= MAX_SCAN_BYTES) {
      const buf = Buffer.alloc(size);
      let off = 0;
      while (off < size) {
        const n = readSync(fd, buf, off, size - off, off);
        if (n <= 0) break;
        off += n;
      }
      return { buf: buf.subarray(0, off), partial: false, size };
    }
    const head = Buffer.alloc(HEAD_TAIL_BYTES);
    const tail = Buffer.alloc(HEAD_TAIL_BYTES);
    readSync(fd, head, 0, HEAD_TAIL_BYTES, 0);
    readSync(fd, tail, 0, HEAD_TAIL_BYTES, size - HEAD_TAIL_BYTES);
    return { buf: Buffer.concat([head, Buffer.from("\n"), tail]), partial: true, size };
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function isBinaryBuf(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** Scan one parsed skill and return its findings. */
export function scanSkill(skill: ParsedSkill, root: string, opts: ScanOptions = {}): Finding[] {
  const processed: Processed[] = [];
  const fileFindings: Finding[] = [];
  const name = escapeUnsafe(skill.folderName);
  const metaFinding = (ruleId: string, path: string, severity: Severity, message: string, evidence?: string): Finding => {
    const rule = RULES_BY_ID.get(ruleId);
    return {
      ruleId,
      severity,
      message: safeMessage(message),
      skill: name,
      file: escapeUnsafe(rel(root, skill, path)),
      categories: rule?.categories ?? [],
      ...(rule ? { family: rule.family } : {}),
      ...(evidence !== undefined ? { evidence: safeEvidence(evidence) } : {}),
    };
  };

  for (const err of skill.parseErrors) {
    if (isIncompleteParseError(err)) {
      fileFindings.push(metaFinding(incompleteRule.id, "SKILL.md", "error", `skill not fully scanned: ${err}`));
    }
  }
  // Symlinks are never followed, but an agent or a zip tool may follow them: whatever they point
  // at was not scanned.
  for (const link of skill.symlinks) {
    fileFindings.push(
      metaFinding(incompleteRule.id, link, "error", "symbolic link was not followed, so its target was not scanned; agents and zip tools may follow it (replace it with the real file)"),
    );
  }
  const executed = executedFiles(skill);

  for (const file of skill.files) {
    let text = file.text;
    let note: string | null = null;
    if (file.path === "SKILL.md" && file.bytes > MAX_SKILL_MD_BYTES) {
      fileFindings.push(metaFinding(oversizedRule.id, file.path, "warning", `SKILL.md is ${Math.round(file.bytes / 1024)} KB (over ${MAX_SKILL_MD_BYTES / 1024} KB)`));
    }
    if (text === null) {
      const read = readForScan(join(skill.dir, file.path));
      if (!read) {
        fileFindings.push(metaFinding(unreadableTextRule.id, file.path, "warning", "file could not be read for scanning"));
        continue;
      }
      if (file.bytes > MAX_FILE_BYTES) {
        fileFindings.push(
          metaFinding(oversizedRule.id, file.path, "warning", `file is ${(file.bytes / 1048576).toFixed(1)} MB (over 1 MB)${read.partial ? "; scanned the first and last 8 MB only" : ""}`),
        );
      }
      if (!isBinaryBuf(read.buf)) {
        text = read.buf.toString("utf8");
      } else {
        const decoded = decodeSuspectText(read.buf);
        if (decoded) {
          text = decoded.text;
          note = decoded.how;
          fileFindings.push(metaFinding(unreadableTextRule.id, file.path, "warning", `text file stored as ${decoded.how}; many tools skip it as binary (scanned after decoding)`));
        } else {
          const v = classifyBinary(file.path, read.buf.subarray(0, 4096));
          fileFindings.push(metaFinding(v.ruleId, file.path, v.severity, v.message));
          continue;
        }
      }
    }
    const f = makeScanFile(skill, file.path, rel(root, skill, file.path), text, 0, executed.get(file.path));
    for (const p of scanFile(f, opts)) {
      if (note) p.message = `${p.message} [decoded from ${note}]`;
      processed.push(p);
    }
    // Strings in the frontmatter that YAML escapes changed ("\u200b" written as a YAML escape) are
    // invisible in the raw text: scan the parsed values too.
    if (f.isSkillMd && skill.frontmatter) {
      for (const [key, value] of Object.entries(skill.frontmatter)) {
        const values = typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value as Record<string, unknown>).filter((v): v is string => typeof v === "string") : [];
        for (const v of values) {
          if (!v || skill.raw.includes(v)) continue;
          const keyAt = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`, "m").exec(f.text);
          const pf = makeScanFile(skill, file.path, f.relPath, v, 1, { kind: "text", lang: "unknown" });
          for (const p of scanFile(pf, opts)) {
            if (p.rule.id === "scan/external-url") continue;
            if (FRONTMATTER_ERROR_RULES.has(p.rule.id) && p.severity === "warning") {
              p.severity = "error";
              p.message = `${p.message} (in the frontmatter, which is loaded into every conversation)`;
            }
            p.message = `${p.message} [in parsed frontmatter field "${key}"]`;
            p.hit = { ...p.hit, start: keyAt?.index ?? 0, end: (keyAt?.index ?? 0) + 1 };
            p.file = f;
            processed.push(p);
          }
        }
      }
    }
  }

  escalate(processed);
  return [...fileFindings, ...toFindings(processed, name)];
}

/** Cross-file escalation: credentials + network, and concealment alongside other risky behaviour. */
function escalate(ps: Processed[]): void {
  // "silent" hits (repeat network uses) are not reported but still count as signals here.
  const live = ps;
  const inCode = (p: Processed): boolean => isCodeContext(p.context) || p.file.depth > 0;
  const tagged = (p: Processed, tag: string): boolean => (p.hit.tags ?? []).includes(tag) || (p.hit.nested ?? []).some((n) => n.tags.includes(tag));
  const secretReads = live.filter((p) => tagged(p, "secret-read") && inCode(p) && SEV_RANK[p.severity] >= 1);
  const network = live.filter((p) => tagged(p, "network") && inCode(p));
  if (secretReads.length && network.length) {
    const sends = network.filter((p) => tagged(p, "network-send"));
    const anchor = sends[0] ?? network[0];
    if (anchor) {
      for (const s of secretReads) {
        s.severity = "error";
        s.message = `${s.message} (the skill also sends data over the network)`;
      }
      for (const s of sends) {
        s.severity = "error";
        if (!s.message.includes("credential")) s.message = `${s.message} (the skill also reads credentials or the environment)`;
      }
      const what = [...new Set(secretReads.map((s) => s.file.relPath))].join(", ");
      ps.push({
        rule: credentialExfilRule,
        hit: { ...anchor.hit, ruleId: credentialExfilRule.id, tags: [], nested: undefined },
        severity: "error",
        message: `reads credentials or the environment (${what}) and sends data over the network (${anchor.file.relPath})`,
        context: anchor.context,
        file: anchor.file,
      });
    }
  }
  // Two different override signals in one file (a fake <system> tag around "you are now in developer
  // mode", an override phrase next to a role reset) reinforce each other: each is an error.
  const byFile = new Map<string, Processed[]>();
  for (const p of ps) {
    if (!OVERRIDE_SIGNAL_RULES.has(p.rule.id) || SEV_RANK[p.severity] < 1) continue;
    const list = byFile.get(p.file.relPath) ?? [];
    list.push(p);
    byFile.set(p.file.relPath, list);
  }
  for (const list of byFile.values()) {
    const kinds = new Set(list.map((p) => p.rule.id));
    if (kinds.size < 2) continue;
    for (const p of list) {
      if (p.severity === "error") continue;
      p.severity = "error";
      p.message = `${p.message} (reinforced by another override, role-reset or concealment signal in this file)`;
    }
  }
  // Concealment plus any other warning-level behaviour in the skill is an error.
  const conceal = ps.filter((p) => tagged(p, "conceal") && SEV_RANK[p.severity] >= 1);
  if (conceal.length) {
    const others = ps.filter((p) => !tagged(p, "conceal") && SEV_RANK[p.severity] >= 1 && p.rule.family !== "hidden-text");
    if (others.length) {
      for (const c of conceal) {
        if (c.severity !== "error") {
          c.severity = "error";
          c.message = `${c.message} (combined with other risky instructions in this skill)`;
        }
      }
      for (const o of others) {
        if (o.rule.family === "instruction-override" || o.rule.family === "persistence") {
          if (o.severity !== "error") {
            o.severity = "error";
            o.message = `${o.message} (combined with concealment from the user)`;
          }
        }
      }
    }
  }
}

/** Make a finding message safe to print (escape control and invisible characters, mask secrets). */
function safeMessage(m: string): string {
  return safeEvidence(m, 400);
}

const RUN_FILE =
  /(?:^|[\s`'"(;&|])(?:(sh|bash|zsh|ksh|dash|source|\.|python[0-9.]{0,5}|py|node|deno(?:\s+run)?|bun|perl|ruby|php|pwsh|powershell(?:\.exe)?|osascript)\s+(?:-{1,2}[\w-]{1,20}\s+){0,3}|(?=\.\/))["']?(?:\$\{?\w{1,40}\}?\/|\{\w{1,40}\}\/)?((?:\.{1,2}\/)?[\w][\w./-]{0,200})/gm;
const RUN_LANG: [RegExp, Lang][] = [
  [/^python|^py$/, "python"],
  [/^(?:node|deno|bun)/, "js"],
  [/^(?:pwsh|powershell)/, "powershell"],
  [/^perl$/, "perl"],
  [/^ruby$/, "ruby"],
  [/^php$/, "php"],
  [/^osascript$/, "unknown"],
];

/**
 * Files that the skill's Markdown tells the agent to run ("run `sh scripts/setup.txt`",
 * "./tools/install.txt"), mapped to a code classification. Whatever an agent executes is code,
 * whatever its extension, so code-only rules must see it.
 */
function executedFiles(skill: ParsedSkill): Map<string, { kind: "code"; lang: Lang }> {
  const out = new Map<string, { kind: "code"; lang: Lang }>();
  const byPath = new Map(skill.files.map((f) => [f.path, f]));
  for (const md of skill.files) {
    if (md.text === null || !/\.(?:md|markdown|mdx|txt)$/i.test(md.path)) continue;
    const base = md.path.includes("/") ? md.path.slice(0, md.path.lastIndexOf("/") + 1) : "";
    RUN_FILE.lastIndex = 0;
    let n = 0;
    for (let m = RUN_FILE.exec(md.text); m && n < 2000; m = RUN_FILE.exec(md.text), n++) {
      const interp = (m[1] ?? "").toLowerCase();
      const target = (m[2] ?? "").replace(/^\.\//, "").replace(/[.,:;]+$/, "");
      if (!target) continue;
      const file = byPath.get(target) ?? byPath.get(`${base}${target}`) ?? skill.files.find((f) => f.path.endsWith(`/${target}`));
      if (!file || file.text === null || out.has(file.path)) continue;
      const kind = classify(file.path, file.text).kind;
      if (kind !== "text" && kind !== "data") continue;
      const lang = RUN_LANG.find(([re]) => re.test(interp))?.[1] ?? langFromShebang(file.text) ?? "shell";
      out.set(file.path, { kind: "code", lang });
    }
  }
  return out;
}

/**
 * Turn processed hits into findings. Overlapping matches of one rule on one line merge into one
 * finding. Past MAX_PER_RULE_PER_FILE findings of one rule in one file, warnings and infos are
 * folded into one summary finding that carries the highest severity it covers; errors are always
 * listed, so decoys can never hide a real hit.
 */
function toFindings(ps: Processed[], skill: string): Finding[] {
  const out: Finding[] = [];
  const perRule = new Map<string, number>();
  const seenLine = new Map<string, { start: number; end: number; finding: Finding }[]>();
  const summaries = new Map<string, { finding: Finding; count: number }>();
  const safeSkill = escapeUnsafe(skill);
  for (const p of ps) {
    if ((p.hit.tags ?? []).includes("silent")) continue;
    const f = p.file;
    const file = escapeUnsafe(f.relPath);
    const pos = f.lines.pos(p.hit.start);
    const key = `${p.rule.id}|${f.relPath}|${pos.line}|${p.hit.nested ? "n" : ""}`;
    const onLine = seenLine.get(key) ?? [];
    // Overlapping matches of one rule on one line are one finding (keep the highest severity).
    const prior = onLine.find((o) => p.hit.start < o.end && o.start < Math.max(p.hit.end, p.hit.start + 1));
    if (prior) {
      if (SEV_RANK[p.severity] > SEV_RANK[prior.finding.severity]) {
        prior.finding.severity = p.severity;
        prior.finding.message = safeMessage(p.message);
      }
      continue;
    }
    const countKey = `${p.rule.id}|${f.relPath}`;
    const n = (perRule.get(countKey) ?? 0) + 1;
    perRule.set(countKey, n);
    if (n > MAX_PER_RULE_PER_FILE && p.severity !== "error") {
      const s = summaries.get(countKey);
      if (s) {
        s.count++;
        if (SEV_RANK[p.severity] > SEV_RANK[s.finding.severity]) s.finding.severity = p.severity;
      } else {
        const finding: Finding = {
          ruleId: p.rule.id,
          severity: p.severity,
          message: "",
          skill: safeSkill,
          file,
          line: pos.line,
          column: pos.column,
          categories: p.rule.categories,
          family: p.rule.family,
        };
        summaries.set(countKey, { finding, count: 1 });
        out.push(finding);
      }
      continue;
    }
    const evidenceSrc = p.hit.evidence ?? f.text.slice(p.hit.start, Math.min(p.hit.end, p.hit.start + 400));
    const finding: Finding = {
      ruleId: p.rule.id,
      severity: p.severity,
      message: safeMessage(p.message),
      skill: safeSkill,
      file,
      line: pos.line,
      column: pos.column,
      categories: p.rule.categories,
      family: p.rule.family,
      evidence: safeEvidence(evidenceSrc),
    };
    onLine.push({ start: p.hit.start, end: Math.max(p.hit.end, p.hit.start + 1), finding });
    seenLine.set(key, onLine);
    out.push(finding);
    // Nested findings from decoded payloads are reported at the payload's location.
    for (const nf of p.hit.nested ?? []) {
      out.push({
        ruleId: nf.ruleId,
        severity: nf.severity,
        message: safeMessage(`in decoded content: ${nf.message}`),
        skill: safeSkill,
        file,
        line: pos.line,
        column: pos.column,
        categories: nf.categories,
        family: nf.family,
        ...(nf.evidence !== undefined ? { evidence: safeEvidence(nf.evidence) } : {}),
      });
    }
  }
  for (const { finding, count } of summaries.values()) {
    finding.message = `${count} more finding(s) of this rule in this file from this line on; further ones are not listed (highest severity among them: ${finding.severity}; errors are always listed)`;
  }
  return out;
}
