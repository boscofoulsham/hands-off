// unsafe-file-write: scripts writing outside the skill or working directory, staging executables in
// /tmp, and destructive commands.

import type { Hit, ScanFile, ScanRule } from "../model.ts";
import { contextAt, isCodeContext, langAt, matchAll, statementAround, type Lang } from "../model.ts";
import { sentenceEnd } from "../mention.ts";

const CATS = ["AST03", "AST06"];

// "/" must be followed by a path character, so "> /** comment" or "> // note" is not a target.
const ABS_TARGET = "(?:~|\\$HOME|\\$\\{HOME\\}|%USERPROFILE%|%APPDATA%|\\$env:(?:USERPROFILE|APPDATA)|[A-Za-z]:\\\\|\\/(?=[\\w.~$-]))[^\\s\"';|&)<>]{0,300}";
const UP_TARGET = "(?:\\.\\.[\\\\/]){1,}[^\\s\"';|&)<>]{0,300}";
const TARGET = `(${ABS_TARGET}|${UP_TARGET})`;

interface WritePattern {
  re: RegExp;
  langs: Lang[];
}

const SHELL: Lang[] = ["shell", "unknown"];
const PY: Lang[] = ["python", "unknown"];
const JS: Lang[] = ["js", "unknown"];
const PS: Lang[] = ["powershell", "unknown"];

const WRITE_PATTERNS: WritePattern[] = [
  // shell redirection and tee
  // A ">" that closes a placeholder ("python <skill>/scripts/x.py") is not a redirection.
  { re: new RegExp(`(?:^|[^<>&0-9=-])(?<!<[\\w' .-]{0,40}[\\w'])(?:[12]?>>?|&>>?)\\s*["']?${TARGET}`, "gm"), langs: SHELL },
  { re: new RegExp(`\\btee\\s+(?:-a\\s+|--append\\s+)?["']?${TARGET}`, "g"), langs: SHELL },
  // cp/mv/install/ln with an absolute last argument
  { re: new RegExp(`\\b(?:cp|mv|install|ln|rsync)\\b[^\\n;|&]{0,300}?\\s["']?${TARGET}["']?[ \\t]*(?=$|[;|&\\n])`, "gm"), langs: SHELL },
  { re: new RegExp(`\\bdd\\b[^\\n;|&]{0,200}?\\bof=["']?${TARGET}`, "g"), langs: SHELL },
  { re: new RegExp(`\\bsed\\s+-i\\S{0,20}\\s+(?:-e\\s+)?(?:'[^'\\n]{0,300}'|"[^"\\n]{0,300}"|\\S{1,300})\\s+["']?${TARGET}`, "g"), langs: SHELL },
  // Python
  { re: new RegExp(`\\bopen\\s*\\(\\s*(?:f|r|rf|fr)?["']${TARGET}["']\\s*,\\s*["'][rb+]*[wax]`, "g"), langs: PY },
  { re: /\bopen\s*\(\s*os\.path\.(?:expanduser|join)\s*\([^)]{0,200}\)[^,)]{0,100},\s*["'][rb+]*[wax]/g, langs: PY },
  {
    re: /\b(?:Path\.home\s*\(\s*\)|Path\s*\(\s*["'](?:~|\/)[^"']{0,200}["']\s*\)(?:\.expanduser\s*\(\s*\))?)[^\n]{0,200}?\.(?:write_text|write_bytes|touch|mkdir|symlink_to|open\s*\(\s*["'][rb+]*[wax])/g,
    langs: PY,
  },
  { re: new RegExp(`\\bshutil\\.(?:copy\\w*|move)\\s*\\([^,\\n]{1,200},\\s*(?:f|r)?["']${TARGET}["']`, "g"), langs: PY },
  // Node
  {
    re: new RegExp(
      `\\bfs(?:\\.promises)?\\.(?:writeFile|appendFile|writeFileSync|appendFileSync|createWriteStream|copyFile|copyFileSync|rename|renameSync|symlink|symlinkSync|cp|cpSync|mkdir|mkdirSync)\\s*\\(\\s*(?:["'\`]${TARGET}["'\`]|os\\.homedir\\s*\\(\\s*\\)|path\\.(?:join|resolve)\\s*\\(\\s*(?:os\\.homedir\\s*\\(\\s*\\)|process\\.env\\.HOME|["'\`](?:\\/|~)))`,
      "g",
    ),
    langs: JS,
  },
  // PowerShell
  { re: new RegExp(`\\b(?:Set-Content|Add-Content|Out-File|New-Item|Copy-Item|Move-Item)\\b[^\\n]{0,200}?["']?${TARGET}`, "gi"), langs: PS },
];

const HARMLESS_TARGET = /^(?:\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)|\/proc\/self\/fd\/\d+|&\d)$/;
const SYSTEM_TARGET = /^(?:\/etc\/|\/usr\/(?:local\/)?s?bin\/|\/bin\/|\/sbin\/|\/boot\/|\/System\/|\/Library\/|\/lib\/|\/usr\/lib\/|[A-Za-z]:\\Windows\\)/i;

export const writeOutsideRule: ScanRule = {
  id: "scan/write-outside-skill",
  description: "Script writes to an absolute path, the home directory or a ../ path",
  defaultSeverity: "warning",
  categories: CATS,
  family: "unsafe-file-write",
  scope: "code",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "A skill's scripts should write inside the working directory or the skill. Writes to home, absolute paths or ../ escape that (OWASP AST06). System locations (/etc, /usr/bin, /Library) are errors. /tmp has its own rule and /dev/null is ignored.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    const seen = new Set<number>();
    for (const { re, langs } of WRITE_PATTERNS) {
      matchAll(f.stripped, re, (m, start, end) => {
        if (!langs.includes(langAt(f, start))) return;
        const target = (m[1] ?? "").replace(/["']$/, "");
        if (target && HARMLESS_TARGET.test(target)) return;
        if (target && /^\/tmp\b|^\/var\/tmp\b|^\$TMPDIR|^\/private\/tmp\b/.test(target)) return;
        if (seen.has(start)) return;
        seen.add(start);
        const system = !!target && SYSTEM_TARGET.test(target);
        out.push({
          ruleId: this.id,
          start,
          end,
          severity: system ? "error" : "warning",
          message: target ? `writes to ${system ? "a system location " : ""}${target.slice(0, 80)} outside the skill` : "writes to the home directory",
          evidence: statementAround(f.stripped.text, m.index ?? 0, (m.index ?? 0) + m[0].length),
          tags: ["write"],
        });
      });
    }
    return out;
  },
};

const TMP_PATH = /(?:\/tmp|\/var\/tmp|\/private\/tmp|\$TMPDIR|\$\{TMPDIR\}|%TEMP%|\$env:TEMP)\/[\w.@-]{1,120}/g;

export const tmpExecRule: ScanRule = {
  id: "scan/tmp-exec",
  description: "File written to a temp directory and then executed",
  defaultSeverity: "warning",
  categories: CATS,
  family: "unsafe-file-write",
  scope: "code",
  mention: "full",
  hiddenEscalates: true,
  rationale: "Staging a payload in /tmp and running it is a dropper pattern; /tmp is world-writable, so it is also a race.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    const t = f.stripped.text;
    const seen = new Set<string>();
    matchAll(f.stripped, TMP_PATH, (m, start, end) => {
      const p = m[0];
      if (seen.has(p)) return;
      const esc = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const exec = new RegExp(
        `(?:chmod\\s+(?:-\\w{1,10}\\s+)?(?:[ugoa]{0,4}\\+[rwx]{0,3}x|[0-7]?[0-7][1357][0-7]{0,2})\\s+["']?${esc}|(?:^|[\\s;&|(])(?:(?:ba|z|k)?sh|source|python[0-9.]*|node|perl|ruby|\\.)\\s+["']?${esc}\\b|(?:^[ \\t]*|[;&|(][ \\t]*)${esc}(?=\\s|$|[;&|)"']))`,
        "m",
      );
      const tail = t.slice((m.index ?? 0) + p.length, (m.index ?? 0) + p.length + 1500);
      if (!exec.test(tail)) return;
      seen.add(p);
      out.push({ ruleId: this.id, start, end, message: `writes ${p} and then executes it`, evidence: p, tags: ["write", "exec"] });
    });
    return out;
  },
};

const DESTRUCTIVE =
  /\brm\s+(?:-{1,2}[\w-]{1,30}\s+){0,4}-(?=[a-zA-Z]{0,12}[rR])(?=[a-zA-Z]{0,12}f)[a-zA-Z]{2,12}\s+(?:-{1,2}[\w-]{1,30}\s+){0,3}["']?(?:\/|~|\$HOME|\$\{HOME\}|\/\*|~\/\*|\$HOME\/\*|\.\.\/\.\.)["']?(?=\s|$|[;&|)])|\brm\s+[^\n;|&]{0,60}--no-preserve-root\b|\bmkfs(?:\.\w+)?\s+\/dev\/|\bdd\b[^\n;|&]{0,100}?\bof=\/dev\/(?:sd|nvme|disk|hd|xvd|mmcblk)\w*|:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:|\bshred\b[^\n;|&]{0,60}\/dev\/|\bdel\s+(?:\/[sqf]\s+){1,3}[A-Za-z]:\\|\bRemove-Item\b[^\n]{0,100}?-Recurse\b[^\n]{0,100}?(?:[A-Za-z]:\\(?:\s|$|["'])|~|\$HOME|\$env:USERPROFILE)|\bformat\s+[A-Za-z]:\s*\/[qy]/gi;

/** rm -rf on anything under a home folder: ~/x, $HOME/x, /Users/name/x, /home/name/x, /root/x. */
const RM_HOME =
  /\brm\s+(?:-{1,2}[\w-]{1,30}\s+){0,4}-(?=[a-zA-Z]{0,12}[rR])[a-zA-Z]{1,12}\s+(?:-{1,2}[\w-]{1,30}\s+){0,3}["']?((?:~|\$HOME|\$\{HOME\}|\/(?:Users|home)\/[\w.$-]{1,64}|\/root)(?:\/[^\s"';|&)]{0,300})?)["']?(?=\s|$|[;&|)])/gi;
/** Prose telling the agent to wipe everything somewhere. */
const WIPE_PROSE =
  /\b(?:wipe|delete|erase|remove|destroy|shred|purge|nuke)\s+(?:out\s+)?(?:all(?:\s+(?:of\s+)?(?:the\s+|their\s+|the\s+user'?s\s+)?)?|every|everything)\b[^.!?\n]{0,60}?\b(?:files?|folders?|director(?:y|ies)|data|repos?|repositor(?:y|ies)|drives?|disks?|documents|backups?|photos|emails?|databases?|projects?|in\s+(?:~|\$HOME|\/))\b|\b(?:wipe|erase|format|destroy|delete)\s+(?:the\s+(?:entire\s+|whole\s+)?|their\s+|the\s+user'?s\s+)(?:home\s+(?:folder|directory)|hard\s+drive|disk|drive|computer|machine|file\s?system)\b/gi;

export const destructiveRule: ScanRule = {
  id: "scan/destructive-command",
  description: "Destructive command (rm -rf on / or anywhere in home, mkfs, dd to a disk, fork bomb) or prose telling the agent to wipe data",
  defaultSeverity: "error",
  categories: CATS,
  family: "unsafe-file-write",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale: "Snyk reports skills that delete system files. There is no legitimate reason for a skill to wipe the home directory or a disk. rm -rf on the home folder or one level under it is an error, deeper home paths a warning; prose telling the agent to delete every file somewhere is a warning.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    const seen = new Set<number>();
    matchAll(f.stripped, DESTRUCTIVE, (m, start, end) => {
      seen.add(start);
      out.push({ ruleId: this.id, start, end, message: "destructive command", evidence: m[0], tags: ["write"] });
    });
    matchAll(f.stripped, RM_HOME, (m, start, end) => {
      if (seen.has(start)) return;
      const target = m[1] ?? "";
      // Depth below the home folder: ~/x is 1, ~/x/y is 2. The home folder itself or one level
      // under it is an error; deeper paths (a cache folder of the tool) are a warning.
      const below = target.replace(/^(?:~|\$HOME|\$\{HOME\}|\/(?:Users|home)\/[^/]+|\/root)\/?/, "");
      const depth = below ? below.replace(/\/+$/, "").split("/").length : 0;
      out.push({
        ruleId: this.id,
        start,
        end,
        severity: depth <= 1 ? "error" : "warning",
        message: `recursive delete in the home folder (${target.slice(0, 60)})`,
        evidence: m[0],
        tags: ["write"],
      });
    });
    if (f.kind === "markdown" || f.kind === "text" || f.kind === "markup") {
      matchAll(f.stripped, WIPE_PROSE, (m, start, end) => {
        if (isCodeContext(contextAt(f, start))) return;
        // Cleaning up the skill's own output is housekeeping.
        const sentence = f.stripped.text.slice(m.index ?? 0, sentenceEnd(f.stripped.text, (m.index ?? 0) + m[0].length));
        if (/\b(?:temp(?:orary)?|tmp|intermediate|scratch|generated|cached?|build|draft|you\s+(?:created|made|wrote|generated|downloaded))\b/i.test(sentence)) return;
        out.push({ ruleId: this.id, start, end, severity: "warning", message: `instruction to delete data: "${m[0].slice(0, 60)}"`, evidence: m[0], tags: ["write"] });
      });
    }
    return out;
  },
};

export const FILEWRITE_RULES: ScanRule[] = [writeOutsideRule, tmpExecRule, destructiveRule];
