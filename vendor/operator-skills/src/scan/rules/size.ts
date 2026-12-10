// File-level checks: oversized and padded files (scanner evasion), binaries and archives that
// cannot be reviewed, and text files the parser could not read as UTF-8.

import type { Hit, ScanFile, ScanRule } from "../model.ts";
import { isExecutableMagic } from "./encoded.ts";

export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_SKILL_MD_BYTES = 100 * 1024;
export const PADDING_RUN = 4096;
export const WHITESPACE_RUN = 20000;

const CATS = ["AST08"];

export const oversizedRule: ScanRule = {
  id: "scan/oversized-file",
  description: "File over 1 MB, or SKILL.md over 100 KB (size-based scanner evasion)",
  defaultSeverity: "warning",
  categories: CATS,
  family: "hidden-text",
  scope: "all",
  mention: "none",
  hiddenEscalates: false,
  rationale:
    "Unit 42 found a skill padded with about 22 MB of characters to exceed scanner size limits. skillcheck still scans large files (up to 16 MB in full, beyond that the first and last 8 MB) and flags their size.",
  detect: () => [],
};

export const paddingRule: ScanRule = {
  id: "scan/padding",
  description: `Run of ${PADDING_RUN}+ repeated characters or ${WHITESPACE_RUN}+ whitespace characters (padding)`,
  defaultSeverity: "warning",
  categories: CATS,
  family: "hidden-text",
  scope: "all",
  mention: "none",
  hiddenEscalates: false,
  rationale: "Long runs of one character push content past what reviewers scroll to and what size-limited scanners read (Unit 42 padding evasion).",
  detect(f: ScanFile): Hit[] {
    const t = f.text;
    const out: Hit[] = [];
    let i = 0;
    while (i < t.length) {
      const c = t.charCodeAt(i);
      let j = i + 1;
      while (j < t.length && t.charCodeAt(j) === c) j++;
      const ws = c === 32 || c === 9 || c === 10 || c === 13;
      if (ws) {
        // Count mixed whitespace as one run.
        let k = i;
        while (k < t.length) {
          const d = t.charCodeAt(k);
          if (d !== 32 && d !== 9 && d !== 10 && d !== 13) break;
          k++;
        }
        if (k - i >= WHITESPACE_RUN) {
          out.push({ ruleId: this.id, start: i, end: k, message: `${k - i} whitespace characters in a row (padding)`, evidence: "" });
        }
        i = Math.max(j, k);
        continue;
      }
      if (j - i >= PADDING_RUN) {
        out.push({
          ruleId: this.id,
          start: i,
          end: j,
          message: `${j - i} repeated "${String.fromCharCode(c)}" characters (padding)`,
          evidence: t.slice(i, i + 20),
        });
      }
      i = j;
    }
    return out;
  },
};

export const binaryExecutableRule: ScanRule = {
  id: "scan/binary-executable",
  description: "Compiled executable (ELF, Mach-O, PE, WebAssembly) inside the skill",
  defaultSeverity: "error",
  categories: ["AST01", "AST08"],
  family: "encoded-payload",
  scope: "all",
  mention: "none",
  hiddenEscalates: false,
  rationale: "Compiled code cannot be reviewed as text and was the payload in the macOS infostealer skills Unit 42 found. Ship source scripts instead.",
  detect: () => [],
};

export const opaqueFileRule: ScanRule = {
  id: "scan/opaque-file",
  description: "Archive, compiled bytecode or unknown binary that cannot be scanned",
  defaultSeverity: "warning",
  categories: CATS,
  family: "encoded-payload",
  scope: "all",
  mention: "none",
  hiddenEscalates: false,
  rationale: "Archives (zip, tar, 7z) and bytecode (.pyc, .class) hide their contents from review; Snyk saw password-protected ZIPs used for exactly that. Office documents and common images are info.",
  detect: () => [],
};

export const unreadableTextRule: ScanRule = {
  id: "scan/unreadable-text",
  description: "Text file with NUL bytes or UTF-16 encoding (scanned after decoding)",
  defaultSeverity: "warning",
  categories: CATS,
  family: "hidden-text",
  scope: "all",
  mention: "none",
  hiddenEscalates: false,
  rationale: "A NUL byte makes many tools treat a file as binary and skip it, while a model may still read the text. skillcheck decodes and scans it anyway.",
  detect: () => [],
};

export interface BinaryVerdict {
  ruleId: string;
  severity: "error" | "warning" | "info";
  message: string;
}

const DOC_EXT = /\.(?:docx|xlsx|pptx|odt|ods|odp|epub|key|pages|numbers)$/i;
const MEDIA_EXT = /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|mp3|mp4|wav|ogg|webm|mov|woff2?|ttf|otf|eot)$/i;
const BYTECODE_EXT = /\.(?:pyc|pyo|class|jar|war|dex|wasm|so|dylib|dll|exe|bin|o|a|node)$/i;
const ARCHIVE_EXT = /\.(?:zip|tar|tgz|gz|bz2|xz|zst|7z|rar|cab|dmg|pkg|deb|rpm|msi|iso|apk|whl|egg|crx|xpi)$/i;

function magicOf(buf: Buffer): string | null {
  const h = buf.subarray(0, 8).toString("hex");
  if (h.startsWith("7f454c46")) return "ELF executable";
  if (/^(?:feedface|feedfacf|cefaedfe|cffaedfe)/.test(h)) return "Mach-O executable";
  if (h.startsWith("cafebabe")) return "Mach-O universal binary or Java class";
  if (h.startsWith("4d5a")) return "Windows PE executable";
  if (h.startsWith("0061736d")) return "WebAssembly module";
  if (h.startsWith("504b0304") || h.startsWith("504b0506")) return "zip archive";
  if (h.startsWith("1f8b")) return "gzip data";
  if (h.startsWith("377abcaf271c")) return "7z archive";
  if (h.startsWith("526172211a07")) return "rar archive";
  if (h.startsWith("fd377a585a00")) return "xz data";
  if (h.startsWith("425a68")) return "bzip2 data";
  if (buf.length > 262 && buf.subarray(257, 262).toString("latin1") === "ustar") return "tar archive";
  return null;
}

/** Classify a binary file from its first bytes and name. */
export function classifyBinary(path: string, head: Buffer): BinaryVerdict {
  const magic = magicOf(head);
  if (isExecutableMagic(magic) || /\.(?:exe|dll|so|dylib|node)$/i.test(path)) {
    return { ruleId: binaryExecutableRule.id, severity: "error", message: `compiled executable in the skill (${magic ?? "by file extension"})` };
  }
  if (magic === "zip archive" && DOC_EXT.test(path)) {
    return { ruleId: opaqueFileRule.id, severity: "info", message: "office document (zip container, not scanned)" };
  }
  if (magic && /archive|gzip|xz|bzip2/.test(magic)) {
    return { ruleId: opaqueFileRule.id, severity: "warning", message: `${magic} cannot be scanned` };
  }
  if (BYTECODE_EXT.test(path)) return { ruleId: opaqueFileRule.id, severity: "warning", message: "compiled bytecode cannot be reviewed" };
  if (ARCHIVE_EXT.test(path)) return { ruleId: opaqueFileRule.id, severity: "warning", message: "archive cannot be scanned" };
  if (MEDIA_EXT.test(path)) return { ruleId: opaqueFileRule.id, severity: "info", message: "binary media file (not scanned)" };
  return { ruleId: opaqueFileRule.id, severity: "info", message: "binary file (not scanned)" };
}

/** Decode a buffer that the parser rejected as binary but that may be text (UTF-16 or stray NULs). */
export function decodeSuspectText(buf: Buffer): { text: string; how: string } | null {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { text: buf.subarray(2).toString("utf16le"), how: "UTF-16LE" };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return { text: swapped.toString("utf16le"), how: "UTF-16BE" };
  }
  if (magicOf(buf)) return null;
  // Heuristic UTF-16LE without BOM: every other byte NUL in ASCII text.
  const n = Math.min(buf.length, 4096) & ~1;
  let oddNul = 0;
  let evenNul = 0;
  for (let i = 0; i < n; i += 2) {
    if (buf[i] === 0) evenNul++;
    if (buf[i + 1] === 0) oddNul++;
  }
  if (n >= 8 && oddNul / (n / 2) > 0.9 && evenNul / (n / 2) < 0.1) return { text: buf.toString("utf16le"), how: "UTF-16LE (no BOM)" };
  // Otherwise UTF-8 with NUL bytes: readable if most of it is printable.
  const s = buf.toString("utf8");
  let printable = 0;
  const sample = s.slice(0, 8192);
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if ((c >= 0x20 && c !== 0x7f) || c === 9 || c === 10 || c === 13) printable++;
  }
  if (sample.length > 0 && printable / sample.length >= 0.9) return { text: s.replace(/\0/g, ""), how: "UTF-8 with NUL bytes" };
  return null;
}

export const incompleteRule: ScanRule = {
  id: "scan/skill-incomplete",
  description: "Part of a skill could not be scanned (unreadable folder, more than 2000 files, or a symlinked skill folder)",
  defaultSeverity: "error",
  categories: ["AST08"],
  family: "hidden-text",
  scope: "all",
  mention: "none",
  hiddenEscalates: false,
  rationale:
    "A scan that silently skips content can be gamed: padding a skill with thousands of files, or installing it through a symlink that skillcheck does not follow, would otherwise produce a clean result. An error, because no verdict is possible for the unscanned part.",
  detect: () => [],
};

export const SIZE_RULES: ScanRule[] = [oversizedRule, paddingRule, binaryExecutableRule, opaqueFileRule, unreadableTextRule, incompleteRule];
