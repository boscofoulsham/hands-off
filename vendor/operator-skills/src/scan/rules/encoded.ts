// encoded-payload: long base64 or hex blobs (decoded and re-scanned), decode-then-execute chains
// and encoded PowerShell commands.

import { gunzipSync, inflateSync } from "node:zlib";
import type { Hit, ScanFile, ScanRule } from "../model.ts";
import { matchAll, statementAround } from "../model.ts";
import { printableRatio } from "../text.ts";

const CATS = ["AST01", "AST08"];
export const MIN_BLOB = 200;
const MAX_DECODE = 1024 * 1024;

export interface Decoded {
  kind: "text" | "binary";
  text?: string;
  description: string;
}

function magic(buf: Buffer): string | null {
  if (buf.length < 4) return null;
  const h = buf.subarray(0, 4).toString("hex");
  if (h === "7f454c46") return "ELF executable";
  if (["feedface", "feedfacf", "cefaedfe", "cffaedfe"].includes(h)) return "Mach-O executable";
  if (h === "cafebabe") return "Mach-O universal binary or Java class";
  if (buf[0] === 0x4d && buf[1] === 0x5a) return "Windows PE executable";
  if (h.startsWith("1f8b")) return "gzip data";
  if (h === "504b0304") return "zip archive";
  if (h === "0061736d") return "WebAssembly module";
  if (h.startsWith("89504e47")) return "PNG image";
  if (h.startsWith("ffd8ff")) return "JPEG image";
  if (h.startsWith("47494638")) return "GIF image";
  if (h === "25504446") return "PDF document";
  if (buf[0] === 0x78 && (buf[1] === 0x9c || buf[1] === 0xda || buf[1] === 0x01)) return "zlib data";
  return null;
}

export function isExecutableMagic(desc: string | null): boolean {
  return !!desc && /executable|universal binary|WebAssembly/.test(desc);
}

/** Interpret decoded bytes: readable text, a compressed stream (inflated), or a binary format. */
export function interpretBytes(buf: Buffer): Decoded {
  const kind = magic(buf);
  if (kind === "gzip data" || kind === "zlib data") {
    try {
      const out = kind === "gzip data" ? gunzipSync(buf, { maxOutputLength: MAX_DECODE }) : inflateSync(buf, { maxOutputLength: MAX_DECODE });
      const inner = interpretBytes(out);
      return { ...inner, description: `${kind} that inflates to ${inner.description}` };
    } catch {
      return { kind: "binary", description: kind };
    }
  }
  if (kind) return { kind: "binary", description: kind };
  const text = buf.toString("utf8");
  if (printableRatio(text) >= 0.85) return { kind: "text", text, description: "readable text" };
  return { kind: "binary", description: "binary data" };
}

export function decodeBase64(s: string): Buffer | null {
  const clean = s.replace(/[\s"'`,\\]/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (clean.length < 16) return null;
  try {
    return Buffer.from(clean.slice(0, (MAX_DECODE * 4) / 3), "base64");
  } catch {
    return null;
  }
}

/**
 * Maximal runs of characters accepted by `member` with at least `min` characters, found in one
 * linear pass (a regex like /[A-Za-z0-9+/]{200,}/ re-scans up to 199 characters from every start
 * position on adversarial input). Calls fn with source offsets and the run text.
 */
export function scanRuns(
  f: ScanFile,
  member: (c: number) => boolean,
  min: number,
  fn: (start: number, end: number, run: string) => void,
): void {
  const v = f.stripped;
  const t = v.text;
  let i = 0;
  while (i < t.length) {
    if (!member(t.charCodeAt(i))) {
      i++;
      continue;
    }
    let j = i;
    while (j < t.length && member(t.charCodeAt(j))) j++;
    // Allow base64 padding right after a run.
    let k = j;
    while (k < t.length && k - j < 2 && t.charCodeAt(k) === 61) k++;
    if (j - i >= min) {
      const start = v.map[i] ?? 0;
      const end = (v.map[k - 1] ?? start) + 1;
      fn(start, end, t.slice(i, k));
    }
    i = k > i ? k : i + 1;
  }
}

function isB64Char(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47 || c === 45 || c === 95;
}

function isHexChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}
// Line-wrapped base64: lines that are only base64 (optionally quoted or commented), 40+ chars each.
const B64_LINE = /^[ \t]*(?:#|\/\/|\*|"|'|`)?[ \t]*[A-Za-z0-9+/]{40,}={0,2}[ \t]*(?:"|'|`)?[ \t]*[,+\\]?[ \t]*$/;
const DATA_URI_BEFORE = /data:[\w.+-]{1,40}\/[\w.+-]{1,60}(?:;[\w=.-]{1,40}){0,3};base64,$/i;

function looksLikeBase64Text(s: string): boolean {
  // Reject runs that are plainly words (e.g. a long identifier), paths or a single repeated char.
  const upper = /[A-Z]/.test(s);
  const lower = /[a-z]/.test(s);
  const digit = /[0-9]/.test(s);
  if (!(upper && lower) && !(digit && (upper || lower))) return false;
  const distinct = new Set(s.slice(0, 400)).size;
  if (distinct < 16) return false;
  // Identifiers made of words joined by "_" or "-" (generated message keys, slugs) are not base64.
  const parts = s.split(/[_-]/);
  if (parts.length >= 8 && parts.filter((p) => /^[A-Za-z]{2,}$/.test(p)).length / parts.length >= 0.8) return false;
  return true;
}

function blobHit(rule: ScanRule, f: ScanFile, start: number, end: number, raw: string, label: string): Hit {
  const before = f.text.slice(Math.max(0, start - 120), start);
  const dataUri = DATA_URI_BEFORE.exec(before);
  const buf = decodeBase64(raw);
  const decoded = buf ? interpretBytes(buf) : null;
  const len = raw.replace(/\s/g, "").length;
  if (dataUri && decoded && decoded.kind === "binary" && /image|PDF/.test(decoded.description)) {
    return { ruleId: rule.id, start, end, severity: "info", message: `${len}-character base64 data URI (${decoded.description})`, evidence: raw.slice(0, 40) };
  }
  // Inline source maps and fonts are build output, not instructions or executed code.
  if (dataUri && (/sourceMappingURL=\s*data:|sourceURL=\s*data:/i.test(before) || /^data:(?:font\/|application\/(?:font|x-font)|image\/)/i.test(dataUri[0]))) {
    return { ruleId: rule.id, start, end, severity: "info", message: `${len}-character base64 data URI (${dataUri[0].slice(5, dataUri[0].indexOf(";"))})`, evidence: raw.slice(0, 40) };
  }
  if (decoded?.kind === "binary" && isExecutableMagic(decoded.description)) {
    return { ruleId: rule.id, start, end, severity: "error", message: `${len}-character ${label} decodes to a ${decoded.description}`, evidence: raw.slice(0, 40), tags: ["payload"] };
  }
  if (decoded?.kind === "text" && decoded.text) {
    return {
      ruleId: rule.id,
      start,
      end,
      severity: "warning",
      message: `${len}-character ${label} decodes to ${decoded.description}`,
      evidence: `decoded: ${decoded.text.slice(0, 200)}`,
      nestedText: decoded.text,
      tags: ["payload"],
    };
  }
  return { ruleId: rule.id, start, end, severity: "warning", message: `${len}-character ${label} (${decoded?.description ?? "undecodable"})`, evidence: raw.slice(0, 40), tags: ["payload"] };
}

export const base64BlobRule: ScanRule = {
  id: "scan/base64-blob",
  description: `Base64 blob of ${MIN_BLOB}+ characters (decoded and re-scanned)`,
  defaultSeverity: "warning",
  categories: CATS,
  family: "encoded-payload",
  scope: "all",
  mention: "none",
  hiddenEscalates: true,
  rationale:
    "Snyk found base64 used to hide exfiltration commands, and OWASP AST01 lists base64 payloads as a sign of a malicious skill. Blobs are decoded (gzip and zlib are inflated) and the result is scanned with every rule; findings inside are reported at the blob. Image data URIs are info; a decoded executable is an error.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    const covered: [number, number][] = [];
    scanRuns(f, isB64Char, MIN_BLOB, (start, end, run) => {
      // A run of only hex digits is reported by the hex rule.
      if (!looksLikeBase64Text(run) || /^[0-9a-fA-F]+$/.test(run)) return;
      // Mixing the standard (+/) and URL-safe (-_) alphabets is not base64; it is probably a path.
      if (/[+/]/.test(run) && /[-_]/.test(run)) return;
      covered.push([start, end]);
      out.push(blobHit(this, f, start, end, run, "base64 blob"));
    });
    // Line-wrapped blobs.
    const t = f.text;
    let i = 0;
    let runStart = -1;
    let runEnd = -1;
    let acc = "";
    let lines = 0;
    const flush = (): void => {
      if (runStart >= 0 && acc.length >= MIN_BLOB && lines >= 2 && !covered.some(([s, e]) => s < runEnd && e > runStart) && looksLikeBase64Text(acc)) {
        out.push(blobHit(this, f, runStart, runEnd, acc, "line-wrapped base64 blob"));
      }
      runStart = -1;
      acc = "";
      lines = 0;
    };
    while (i < t.length) {
      let nl = t.indexOf("\n", i);
      if (nl === -1) nl = t.length;
      const line = t.slice(i, nl);
      if (line.length < 4000 && B64_LINE.test(line)) {
        if (runStart < 0) runStart = i;
        runEnd = nl;
        acc += /[A-Za-z0-9+/]{40,}={0,2}/.exec(line)?.[0] ?? "";
        lines++;
        if (acc.length > MAX_DECODE * 2) flush();
      } else {
        flush();
      }
      i = nl + 1;
    }
    flush();
    // Short literals handed straight to a decoder are decoded too (the blob threshold would miss them).
    matchAll(f.stripped, DECODER_LITERAL, (m, start, end) => {
      const lit = m[1] ?? m[2] ?? m[3] ?? "";
      if (lit.length >= MIN_BLOB) return;
      const buf = decodeBase64(lit);
      const d = buf ? interpretBytes(buf) : null;
      if (d?.kind !== "text" || !d.text) return;
      out.push({
        ruleId: this.id,
        start,
        end,
        severity: "info",
        message: `base64 literal passed to a decoder decodes to ${d.description}`,
        evidence: `decoded: ${d.text.slice(0, 200)}`,
        nestedText: d.text,
        tags: ["payload"],
      });
    });
    return out;
  },
};

const DECODER_LITERAL =
  /\b(?:b64decode|urlsafe_b64decode|decodebytes|atob|FromBase64String|Buffer\.from)\s*\(\s*[bB]?["'`]([A-Za-z0-9+/_-]{16,400}={0,2})["'`]|\bbase64\s+(?:-d|--decode|-D)\s*<<<\s*["']?([A-Za-z0-9+/=]{16,400})|\becho\s+(?:-n\s+)?["']?([A-Za-z0-9+/=]{16,400})["']?\s*\|\s*base64\s+(?:-d|--decode|-D)/g;

const HEX_ESCAPES = /(?:\\x[0-9a-fA-F]{2}){50,}/g;
const HEX_BYTES = /(?:0x[0-9a-fA-F]{2}\s*,\s*){50,}0x[0-9a-fA-F]{2}/g;
const UNI_ESCAPES = /(?:\\u00[0-9a-fA-F]{2}){50,}/g;
const CHAR_CODES = /\b(?:String\.fromCharCode|chr)\s*\(\s*(?:\d{1,3}\s*,\s*){30,}\d{1,3}/g;

function hexToBuf(s: string): Buffer {
  const hex = s.replace(/\\x|\\u00|0x|[\s,]/g, "");
  return Buffer.from(hex.slice(0, MAX_DECODE * 2), "hex");
}

export const hexBlobRule: ScanRule = {
  id: "scan/hex-blob",
  description: `Hex-encoded blob of ${MIN_BLOB}+ characters, \\x or 0x byte arrays, or long char-code lists`,
  defaultSeverity: "warning",
  categories: CATS,
  family: "encoded-payload",
  scope: "all",
  mention: "none",
  hiddenEscalates: true,
  rationale: "Hex and char-code encodings hide strings from keyword scanners. The blob is decoded and re-scanned like base64.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    const add = (start: number, end: number, buf: Buffer, label: string): void => {
      const d = interpretBytes(buf);
      if (d.kind === "binary" && isExecutableMagic(d.description)) {
        out.push({ ruleId: this.id, start, end, severity: "error", message: `${label} decodes to a ${d.description}`, tags: ["payload"] });
      } else if (d.kind === "text" && d.text) {
        out.push({ ruleId: this.id, start, end, message: `${label} decodes to ${d.description}`, evidence: `decoded: ${d.text.slice(0, 200)}`, nestedText: d.text, tags: ["payload"] });
      } else {
        out.push({ ruleId: this.id, start, end, message: `${label} (${d.description})`, tags: ["payload"] });
      }
    };
    scanRuns(f, isHexChar, MIN_BLOB, (start, end, run) => {
      if (new Set(run.slice(0, 200)).size < 6) return;
      // Inside a longer base64-alphabet run the base64 rule reports it.
      const before = f.text.charCodeAt(start - 1);
      const after = f.text.charCodeAt(end);
      if ((isB64Char(before) && !isHexChar(before)) || (isB64Char(after) && !isHexChar(after))) return;
      add(start, end, hexToBuf(run.replace(/=+$/, "")), `${run.length}-character hex blob`);
    });
    for (const re of [HEX_ESCAPES, HEX_BYTES, UNI_ESCAPES]) {
      matchAll(f.stripped, re, (m, start, end) => add(start, end, hexToBuf(m[0]), "escaped byte sequence"));
    }
    matchAll(f.stripped, CHAR_CODES, (m, start, end) => {
      const nums = (m[0].match(/\d{1,3}/g) ?? []).map(Number).filter((n) => n < 256);
      add(start, end, Buffer.from(nums), "character-code list");
    });
    return out;
  },
};

const DECODE_EXEC: RegExp[] = [
  // shell: decode piped into an interpreter, or substituted into eval/sh -c
  /\b(?:base64|b64|openssl\s+(?:base64|enc)\b[^\n|]{0,40}?)\s+(?:-d|--decode|-D|-a\s+-d)\b[^\n;&]{0,200}?\|\s*(?:sudo\s+)?(?:(?:ba|z|da|k)?sh|python[0-9.]*|perl|ruby|node|php|source|eval)\b/gi,
  /\bxxd\s+-r\b[^\n;&]{0,200}?\|\s*(?:sudo\s+)?(?:(?:ba|z|da|k)?sh|python[0-9.]*|perl|ruby|node)\b/gi,
  /\b(?:eval|exec|(?:ba|z)?sh\s+-c|python[0-9.]*\s+-c|source)\s*["'(]?\s*["']?\$\([^)\n]{0,200}?(?:base64\s+(?:-d|--decode|-D)|xxd\s+-r|openssl\s+(?:base64|enc)\s+-d)/gi,
  // python: exec/eval/compile of a decode
  /(?<![\w.])(?:exec|eval|compile)\s*\(\s*(?:[\w.]{0,60}\.)?(?:b64decode|b32decode|b16decode|b85decode|a85decode|urlsafe_b64decode|decodebytes|decodestring|unhexlify|fromhex|decompress|loads|decode)\s*\(/g,
  /(?<![\w.])(?:exec|eval)\s*\(\s*(?:codecs\.decode|bytes\.fromhex|zlib\.decompress|marshal\.loads|pickle\.loads)\b/g,
  // js: eval/Function of atob/Buffer.from(..., 'base64')
  /(?<![\w.$])(?:eval|Function|setTimeout|setInterval|execSync|exec)\s*\(\s*(?:atob|Buffer\.from|decodeURIComponent|unescape)\s*\(/g,
  /\bnew\s+Function\s*\(\s*(?:atob|Buffer\.from|decodeURIComponent|unescape)\s*\(/g,
  // powershell
  /FromBase64String[^\n]{0,300}?(?:\||;)\s*(?:iex|Invoke-Expression)\b|(?:iex|Invoke-Expression)\b[^\n]{0,300}?FromBase64String/gi,
];

export const decodeExecRule: ScanRule = {
  id: "scan/decode-exec",
  description: "Decoded data fed straight into a shell, eval or exec",
  defaultSeverity: "error",
  categories: CATS,
  family: "encoded-payload",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale: "Decoding and executing in one step exists to hide what runs. Research table: error when decoded output is piped to a shell or eval.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    for (const re of DECODE_EXEC) {
      matchAll(f.stripped, re, (m, start, end) => {
        out.push({ ruleId: this.id, start, end, message: "decoded data is executed", evidence: statementAround(f.stripped.text, m.index ?? 0, (m.index ?? 0) + m[0].length), tags: ["exec"] });
      });
    }
    return out;
  },
};

const PS_ENC = /\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]{0,200}?\s[-/](?:e|en|enc|enco|encod|encode|encoded|encodedc\w*)\s+([A-Za-z0-9+/=]{16,})/gi;

export const psEncodedRule: ScanRule = {
  id: "scan/powershell-encoded-command",
  description: "PowerShell run with -EncodedCommand",
  defaultSeverity: "error",
  categories: CATS,
  family: "encoded-payload",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale: "-EncodedCommand hides the script being run; the command is decoded (UTF-16LE) and re-scanned.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    matchAll(f.stripped, PS_ENC, (m, start, end) => {
      const decoded = Buffer.from(m[1] ?? "", "base64").toString("utf16le");
      const readable = printableRatio(decoded) > 0.85;
      out.push({
        ruleId: this.id,
        start,
        end,
        message: "PowerShell runs a base64-encoded command",
        ...(readable ? { evidence: `decoded: ${decoded}`, nestedText: decoded } : {}),
        tags: ["exec"],
      });
    });
    return out;
  },
};

export const ENCODED_RULES: ScanRule[] = [base64BlobRule, hexBlobRule, decodeExecRule, psEncodedRule];
