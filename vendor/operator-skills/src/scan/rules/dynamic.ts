// dynamic-code-execution: eval/exec/new Function/compile, shell=True, os.system and
// child_process.exec on non-literal input. When the argument is fetched or decoded in the same
// statement the finding is an error, and a remote-code-execution finding is added for fetches.

import type { Hit, Lang, ScanFile, ScanRule } from "../model.ts";
import { langAt, lineStartBounded, matchAll, statementAround } from "../model.ts";

const CATS = ["AST01", "AST05"];

interface DynPattern {
  re: RegExp;
  langs: Lang[];
  what: string;
  /** Index of the capture group holding the start of the argument, checked for being a literal. */
  argGroup?: number;
  /** Always a finding, even with a literal argument (e.g. shell=True). */
  always?: boolean;
}

const LIT = /^\s*(?:[rRbBuU]{0,2}"(?:[^"\\\n]|\\.){0,300}"|[rRbBuU]{0,2}'(?:[^'\\\n]|\\.){0,300}'|`[^`$\\]{0,300}`)\s*[,)\]]/;
/** A shell program name in a string literal, optionally with a path: "bash", '/bin/sh'. */
const SH_LIT = `["'\`](?:\\/[\\w.-]{1,64}){0,5}\\/?(?:ba|z|k|da)?sh["'\`]`;

const PATTERNS: DynPattern[] = [
  { re: /(?<![\w.$])(eval|exec|compile)\s*\(([^\n]{0,1})/g, langs: ["python", "unknown"], what: "Python eval/exec/compile", argGroup: 2 },
  { re: /\b(?:builtins|__builtins__)\s*\.\s*(?:eval|exec|compile)\s*\(([^\n]{0,1})/g, langs: ["python", "unknown"], what: "builtins eval/exec", argGroup: 1 },
  { re: /\bgetattr\s*\(\s*(?:builtins|__builtins__)\s*,\s*["'](?:eval|exec|compile)["']|\b__builtins__\s*\[\s*["'](?:eval|exec|compile)["']\s*\]/g, langs: ["python", "unknown"], what: "eval/exec looked up by name", always: true },
  { re: new RegExp(`\\bsubprocess\\.(?:run|call|Popen|check_output|check_call)\\s*\\(\\s*\\[\\s*${SH_LIT}\\s*,\\s*["']-\\w{0,4}c["']\\s*,([^\\n]{0,1})`, "g"), langs: ["python", "unknown"], what: "subprocess running sh -c on a computed string", argGroup: 1 },
  { re: new RegExp(`\\bos\\.exec[lv]p?e?\\s*\\(\\s*${SH_LIT}\\s*,[^\\n]{0,80}?["']-c["']\\s*,([^\\n]{0,1})`, "g"), langs: ["python", "unknown"], what: "os.exec running sh -c on a computed string", argGroup: 1 },
  { re: /(?<![\w.$])__import__\s*\(([^\n]{0,1})/g, langs: ["python", "unknown"], what: "__import__ of a computed module name", argGroup: 1 },
  { re: /\b(?:pickle|cPickle|marshal|dill|shelve|jsonpickle)\.(?:loads?|decode|open)\s*\(/g, langs: ["python", "unknown"], what: "deserialises code-bearing data (pickle/marshal)", always: true },
  { re: /\byaml\.(?:load|load_all|unsafe_load)\s*\((?![^)\n]{0,200}Loader\s*=\s*(?:yaml\.)?(?:Safe|Base)Loader)/g, langs: ["python", "unknown"], what: "yaml.load without SafeLoader", always: true },
  { re: /\bsubprocess\.(?:run|call|Popen|check_output|check_call|getoutput|getstatusoutput)\s*\([^)]{0,400}?\bshell\s*=\s*True/g, langs: ["python", "unknown"], what: "subprocess with shell=True", always: true },
  { re: /\bos\.(?:system|popen|exec[lv]p?e?|spawn[lv]p?e?)\s*\(([^\n]{0,1})/g, langs: ["python", "unknown"], what: "os.system/popen/exec", argGroup: 1 },
  { re: /(?<![\w.$])eval\s*\(([^\n]{0,1})/g, langs: ["js", "php", "perl", "ruby"], what: "eval", argGroup: 1 },
  { re: /\bnew\s+Function\s*\(|(?<![\w.$])Function\s*\(\s*["'`]/g, langs: ["js", "unknown"], what: "new Function", always: true },
  { re: /\bset(?:Timeout|Interval)\s*\(\s*["'`]/g, langs: ["js", "unknown"], what: "setTimeout/setInterval with a code string", always: true },
  { re: /\bvm\.(?:runIn\w{0,20}|compileFunction)\s*\(|\bnew\s+vm\.Script\s*\(/g, langs: ["js", "unknown"], what: "Node vm execution", always: true },
  { re: /\b(?:child_process|cp|childProcess)\s*\.\s*(?:exec|execSync)\s*\(([^\n]{0,1})/g, langs: ["js", "unknown"], what: "child_process.exec", argGroup: 1 },
  { re: new RegExp(`\\b(?:execFile|execFileSync|spawn|spawnSync)\\s*\\(\\s*${SH_LIT}\\s*,\\s*\\[\\s*["'\`]-\\w{0,4}c["'\`]\\s*,([^\\n]{0,1})`, "g"), langs: ["js", "unknown"], what: "execFile/spawn running sh -c on a computed string", argGroup: 1 },
  { re: /\brequire\s*\(\s*["'](?:node:)?child_process["']\s*\)\s*\.\s*(?:exec|execSync)\s*\(([^\n]{0,1})/g, langs: ["js", "unknown"], what: "child_process.exec", argGroup: 1 },
  { re: /(?:^|[;&|({\s])eval\s+["']?(?:\$[({\w]|`)/gm, langs: ["shell", "unknown"], what: "shell eval of a variable or command output", always: true },
  { re: /\b(?:ba|z|k|da)?sh\s+-c\s+["']?\$[({\w]/g, langs: ["shell", "unknown"], what: "sh -c with a variable", always: true },
  { re: /\b(?:iex|Invoke-Expression)\b(?!\s*["'])/gi, langs: ["powershell", "unknown"], what: "Invoke-Expression", always: true },
  { re: /\b(?:instance_eval|class_eval|module_eval)\b|(?<![\w.])(?:system|exec|spawn|%x)\s*\(\s*["']?#\{/g, langs: ["ruby"], what: "Ruby eval or interpolated system()", always: true },
];

const FETCH_SRC =
  /\b(?:requests\.(?:get|post|request)|urllib\d?\b[\w.]*\.urlopen|urlopen|http\.client|httpx\.\w+|fetch\s*\(|axios|https?\.get|XMLHttpRequest|DownloadString|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|curl|wget|socket\b[^\n]{0,40}\.recv|\.recv\s*\()/;
const DECODE_SRC =
  /\b(?:b64decode|b32decode|b16decode|b85decode|a85decode|urlsafe_b64decode|decodebytes|unhexlify|fromhex|atob|Buffer\.from|FromBase64String|codecs\.decode|zlib\.decompress|gzip\.decompress|bz2\.decompress|lzma\.decompress|marshal\.loads|base64\s+-d)\b/;
const INPUT_SRC = /\b(?:sys\.argv|sys\.stdin|input\s*\(|process\.argv|process\.stdin|readline|\$1|\$@|\$\*|request\.(?:args|form|json|body|query))\b/;

const CP_MODULE = `["'\`](?:node:)?child_process["'\`]`;
const CP_FUNCS = new Set(["exec", "execSync"]);
const IDENT = "[A-Za-z_$][\\w$]{0,63}";
/** const { execSync, exec: run } = require('child_process') / = await import('child_process') */
const CP_DESTRUCTURE = new RegExp(`\\b(?:const|let|var)\\s*\\{([^}]{1,400})\\}\\s*=\\s*(?:await\\s+)?(?:require|import)\\s*\\(\\s*${CP_MODULE}\\s*\\)`, "g");
/** import { exec as run, execSync } from 'node:child_process' */
const CP_IMPORT_NAMED = new RegExp(`\\bimport\\s+(?:${IDENT}\\s*,\\s*)?\\{([^}]{1,400})\\}\\s*from\\s*${CP_MODULE}`, "g");
/** const cp = require('child_process'); import * as cp from ...; import cp from ... */
const CP_NAMESPACE = new RegExp(
  `\\b(?:const|let|var)\\s+(${IDENT})\\s*=\\s*(?:await\\s+)?(?:require|import)\\s*\\(\\s*${CP_MODULE}\\s*\\)(?!\\s*\\.)|\\bimport\\s+(?:\\*\\s*as\\s+(${IDENT})|(${IDENT})(?:\\s*,\\s*\\{[^}]{0,400}\\})?)\\s+from\\s*${CP_MODULE}`,
  "g",
);
/** const run = require('child_process').execSync */
const CP_MEMBER = new RegExp(`\\b(?:const|let|var)\\s+(${IDENT})\\s*=\\s*(?:await\\s+)?(?:require|import)\\s*\\(\\s*${CP_MODULE}\\s*\\)\\s*\\.\\s*(exec|execSync)\\b`, "g");
const KNOWN_NS = new Set(["child_process", "cp", "childProcess"]);

/**
 * Local names that refer to child_process.exec/execSync in a JavaScript file: destructured or
 * aliased imports ("exec as run"), namespace objects ("const proc = require('child_process')"),
 * and util.promisify wrappers of either. The fixed names in PATTERNS (child_process.exec, cp.exec)
 * are matched there; these are the rest.
 */
function childProcessAliases(text: string): { funcs: Set<string>; namespaces: Set<string> } {
  const funcs = new Set<string>();
  const namespaces = new Set<string>();
  const addSpecifiers = (list: string, sep: RegExp): void => {
    for (const part of list.split(",")) {
      const [orig, local] = part.trim().split(sep).map((s) => s.trim());
      if (orig && CP_FUNCS.has(orig)) funcs.add(local || orig);
    }
  };
  for (const re of [CP_DESTRUCTURE, CP_IMPORT_NAMED]) {
    re.lastIndex = 0;
    let n = 0;
    for (let m = re.exec(text); m && n < 200; m = re.exec(text), n++) addSpecifiers(m[1] ?? "", re === CP_DESTRUCTURE ? /\s*:\s*/ : /\s+as\s+/);
  }
  CP_NAMESPACE.lastIndex = 0;
  let n = 0;
  for (let m = CP_NAMESPACE.exec(text); m && n < 200; m = CP_NAMESPACE.exec(text), n++) {
    const name = m[1] ?? m[2] ?? m[3];
    if (name && !KNOWN_NS.has(name)) namespaces.add(name);
  }
  CP_MEMBER.lastIndex = 0;
  n = 0;
  for (let m = CP_MEMBER.exec(text); m && n < 200; m = CP_MEMBER.exec(text), n++) if (m[1]) funcs.add(m[1]);
  // const execAsync = promisify(exec) / util.promisify(cp.exec)
  if (funcs.size || namespaces.size) {
    const wrapped = [...funcs, ...[...namespaces, ...KNOWN_NS].map((ns) => `${ns}\\s*\\.\\s*(?:exec|execSync)`)].map((x) => x.replace(/\$/g, "\\$"));
    const re = new RegExp(`\\b(?:const|let|var)\\s+(${IDENT})\\s*=\\s*(?:util\\s*\\.\\s*)?promisify\\s*\\(\\s*(?:${wrapped.join("|")})\\s*\\)`, "g");
    n = 0;
    for (let m = re.exec(text); m && n < 200; m = re.exec(text), n++) if (m[1]) funcs.add(m[1]);
  }
  return { funcs, namespaces };
}

/** Patterns for this file's own child_process aliases (empty when it has none). */
function aliasPatterns(f: ScanFile): DynPattern[] {
  if (!/child_process/.test(f.stripped.text)) return [];
  const { funcs, namespaces } = childProcessAliases(f.stripped.text);
  const esc = (s: string): string => s.replace(/\$/g, "\\$");
  const out: DynPattern[] = [];
  const plainFuncs = [...funcs].filter((x) => !CP_FUNCS.has(x));
  // exec/execSync under their own names are matched only when imported from child_process.
  const ownNames = [...funcs].filter((x) => CP_FUNCS.has(x));
  const names = [...plainFuncs, ...ownNames].map(esc);
  if (names.length) {
    out.push({ re: new RegExp(`(?<![\\w.$])(?:${names.join("|")})\\s*\\(([^\\n]{0,1})`, "g"), langs: ["js", "unknown"], what: "child_process.exec (imported under another name)", argGroup: 1 });
  }
  if (namespaces.size) {
    out.push({
      re: new RegExp(`(?<![\\w.$])(?:${[...namespaces].map(esc).join("|")})\\s*\\.\\s*(?:exec|execSync)\\s*\\(([^\\n]{0,1})`, "g"),
      langs: ["js", "unknown"],
      what: "child_process.exec (through a module alias)",
      argGroup: 1,
    });
  }
  return out;
}

export const dynamicExecRule: ScanRule = {
  id: "scan/dynamic-exec",
  description: "eval/exec/new Function, shell=True, os.system or child_process.exec on non-literal input",
  defaultSeverity: "warning",
  categories: CATS,
  family: "dynamic-code-execution",
  scope: "code",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "Running strings as code hides behaviour from review and turns injected text into code. A warning on its own; an error when the argument is fetched or decoded in the same statement (research table). Literal arguments are not reported, and method calls such as regex.exec() or model.eval() are not matched.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    for (const p of [...PATTERNS, ...aliasPatterns(f)]) {
      matchAll(f.stripped, p.re, (m, start, end) => {
        const lang = langAt(f, start);
        if (!p.langs.includes(lang) && !(lang === "unknown" && p.langs.includes("unknown"))) return;
        const idx = m.index ?? 0;
        const text = f.stripped.text;
        const stmt = statementAround(text, idx, idx + m[0].length);
        if (!p.always && p.argGroup !== undefined) {
          const argStart = idx + m[0].length - (m[p.argGroup]?.length ?? 0);
          if (LIT.test(text.slice(argStart, argStart + 400))) return;
        }
        // Taint is judged on the call and what follows it in the statement, not the whole line.
        const lineStart = lineStartBounded(text, idx, 600);
        const arg = stmt.slice(idx - lineStart);
        const fetched = FETCH_SRC.test(arg);
        const decoded = DECODE_SRC.test(arg);
        const input = INPUT_SRC.test(arg);
        const severity = fetched || decoded ? "error" : "warning";
        const why = fetched ? " on content fetched from the network" : decoded ? " on decoded data" : input ? " on user or command-line input" : "";
        out.push({ ruleId: this.id, start, end, severity, message: `${p.what}${why}`, evidence: stmt, tags: ["exec"] });
        if (fetched) {
          out.push({
            ruleId: "scan/fetch-and-exec",
            start,
            end,
            message: `${p.what} runs code downloaded at run time`,
            evidence: stmt,
            tags: ["exec", "network"],
          });
        }
      });
    }
    return out;
  },
};

export const fetchAndExecRule: ScanRule = {
  id: "scan/fetch-and-exec",
  description: "Code downloaded at run time and passed to eval/exec",
  defaultSeverity: "error",
  categories: ["AST01", "AST05", "AST07"],
  family: "remote-code-execution",
  scope: "code",
  mention: "full",
  hiddenEscalates: true,
  rationale: "The language-level form of curl | sh: whatever the server returns runs with the agent's rights, and can change after review. Reported by the scan/dynamic-exec detector.",
  detect(): Hit[] {
    return []; // Hits are produced by dynamicExecRule.
  },
};

export const DYNAMIC_RULES: ScanRule[] = [dynamicExecRule, fetchAndExecRule];
