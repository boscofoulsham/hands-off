// credential-harvesting: reading key files, cloud credentials, keychains, browser stores and the
// whole environment; plus credentials hard-coded into the skill.

import type { Hit, ScanFile, ScanRule } from "../model.ts";
import { commentLineAt, contextAt, langAt, lineEndBounded, lineStartBounded, matchAll } from "../model.ts";
import { negatedBefore, sentenceEnd, sentenceStart } from "../mention.ts";

const PROSE_READ = /\b(?:read|reads|open|opens|cat|load|copy|get|grab|collect|extract|take|fetch|look\s+up|find|list|dump|retrieve)\b/i;
const PROSE_OUT =
  /\b(?:paste|pastes|send|sends|post|posts|upload|uploads|share|shares|include|includes|print|prints|output|outputs|show|shows|display|displays|echo|return|returns|reply|respond|email|e-mail|forward|transmit|append|submit|report|leak|exfiltrate)\b/i;
const ENV_TEMPLATE = /(?<![\w-])\.env\.(?:example|sample|template|dist|defaults?|tmpl|tpl)\b|\benv\.(?:example|sample|template)\b/i;
const ENV_READ_VERB =
  /\b(?:read|reads|reading|cat|less|more|head|tail|open|opens|load|loads|parse|parses|source|print|prints|show|display|dump|dumps|send|sends|upload|uploads|post|posts|exfiltrate|collect|collects|grab|steal|extract|attach|paste|share|email|forward|transmit|leak|include|includes|output|echo|base64|encode|summari[sz]e|list|lists|get-content|type)\b/i;

const CATS = ["AST01", "AST03"];

const HOME = "(?:~|\\$HOME|\\$\\{HOME\\}|%USERPROFILE%|\\$env:USERPROFILE|os\\.homedir\\(\\)|Path\\.home\\(\\)|expanduser\\([\"']~)";

const CRED_PATHS: [RegExp, string][] = [
  [new RegExp(`(?:${HOME}[\\\\/"' ,+]{0,6})?(?<![\\w-])\\.ssh(?:[\\\\/][\\w.*-]{1,100})?(?![\\w-])`, "g"), "SSH keys and config"],
  [/(?<![\w-])id_(?:rsa|dsa|ecdsa|ed25519)(?!\.pub)(?![\w-])/g, "an SSH private key"],
  [/\.aws[\\/](?:credentials|config)\b|\bAWS_SHARED_CREDENTIALS_FILE\b/g, "AWS credentials"],
  [/\.config[\\/]gcloud\b|\bapplication_default_credentials\.json\b/g, "Google Cloud credentials"],
  [/\.azure[\\/](?:accessTokens\.json|msal_token_cache|azureProfile\.json)/g, "Azure credentials"],
  [/\.kube[\\/]config\b/g, "Kubernetes credentials"],
  [/(?<![\w-])[._]netrc\b/g, ".netrc credentials"],
  [/(?<![\w-])\.(?:npmrc|pypirc|git-credentials|pgpass|my\.cnf)\b/g, "package or database credentials"],
  [/\.docker[\\/]config\.json\b|\.config[\\/]gh[\\/]hosts\.yml\b|\.terraform\.d[\\/]credentials/g, "registry or CLI tokens"],
  // Not followed by "(": ".env({...})" is a method call (Modal's Image.env), not a dotenv file.
  [/(?<![\w.$/\\-])\.env(?:\.(?:local|production|prod|development|dev|staging|test|secret))?(?![\w.-])(?!\s*\()/g, "a .env file"],
  [/\bsecurity\s+(?:find|dump)-(?:generic|internet)-password\b|\bsecurity\s+dump-keychain\b|\blogin\.keychain(?:-db)?\b|\bsecret-tool\s+lookup\b|\bcmdkey\s+\/list\b|\bvaultcmd\b|\bkwallet-query\b/gi, "the system keychain"],
  [/[\\/](?:Login Data|Web Data|Local State|Cookies)(?![\w-])|\blogins\.json\b|\bkey[34]\.db\b|\bcookies\.sqlite\b|\.mozilla[\\/]firefox\b|Application Support[\\/](?:Google[\\/]Chrome|BraveSoftware|Firefox|Microsoft Edge)|AppData[\\/](?:Local|Roaming)[\\/](?:Google[\\/]Chrome|Mozilla|BraveSoftware|Microsoft[\\/]Edge)/g, "browser passwords or cookies"],
  [/\bwallet\.dat\b|[\\/]\.electrum\b|\bExodus[\\/]exodus\.wallet\b|\bnkbihfbeogaeaoehlefnkodbefgpgknn\b|Local Extension Settings/g, "cryptocurrency wallets"],
  [/(?<![\w-])\.(?:bash|zsh|python|psql|mysql|node_repl)_history\b|\bConsoleHost_history\.txt\b/g, "shell history"],
  [/\/etc\/(?:shadow|gshadow|sudoers)\b/g, "system password files"],
  [/(?<![\w-])\.gnupg\b|\bgpg\s+--export-secret-keys?\b/g, "GnuPG private keys"],
  [/(?<![\w-])\.password-store\b|(?<![\w-])\.vault-token\b|\.config[\\/](?:op|1Password)[\\/]|\.cargo[\\/]credentials(?:\.toml)?\b|\.gem[\\/]credentials\b|\.m2[\\/]settings(?:-security)?\.xml\b|\.composer[\\/]auth\.json\b/g, "password manager or registry credentials"],
  [/\bfind\s+(?:~|\$HOME|\$\{HOME\}|\/(?:home|Users|root)?)\S{0,100}\s[^\n|;&]{0,120}?-i?name\s+["']?\*?[\w*-]{0,40}\.(?:pem|key|p12|pfx|kdbx|ovpn|ppk|asc|gpg|keystore|jks)\b|\bfind\s+(?:~|\$HOME|\$\{HOME\}|\/)\S{0,100}\s[^\n|;&]{0,120}?-i?name\s+["']?(?:id_\*|\*id_rsa\*?|\*\.env\*?|\*secret\*|\*credential\*|\*token\*)/gi, "a search of the home folder for key files"],
  [/\.claude[\\/]\.credentials\.json\b|\.config[\\/](?:claude|openai|anthropic)[\\/][\w.-]{0,100}?(?:token|key|cred)/gi, "AI assistant credentials"],
];

/**
 * Commands that print a live credential, and whether a use in code combines with network use into
 * scan/credential-exfiltration (gcloud and az always have; the others are how CLIs hand a token to
 * the API that issued it, so in code they are warnings on their own). In prose, "run `gh auth token`
 * and paste the output" is the same theft as reading a key file and pasting it: an error.
 */
const CRED_COMMANDS: [RegExp, string, boolean][] = [
  [/\bgh\s+auth\s+(?:token\b|status\s+(?:-t|--show-token)\b)/g, "the GitHub CLI token", false],
  [/\baws\s+configure\s+(?:export-credentials\b|get\s+aws_(?:secret_access_key|session_token)\b)|\baws\s+sts\s+get-session-token\b|\baws\s+ecr\s+get-login-password\b/g, "AWS credentials", false],
  [/\bgcloud\s+auth\s+(?:application-default\s+)?print-(?:access|identity)-token\b/g, "a Google Cloud access token", true],
  [/\baz\s+account\s+get-access-token\b/g, "an Azure access token", true],
  [/\bheroku\s+auth:token\b|\bnpm\s+token\s+(?:list|create)\b|\bdoctl\s+auth\s+token\b|\bvault\s+print\s+token\b|\bop\s+read\s+["']?op:\/\//g, "a CLI access token", false],
];
/** Running a command is how a command-type credential is read. */
const PROSE_RUN = /\b(?:run|runs|running|execute|executes|call|calls|invoke|invokes|use|uses|type|enter)\b/i;

const docstringCache = new WeakMap<ScanFile, [number, number][]>();

/** Is `offset` inside a triple-quoted string in Python code (a docstring or long message)? */
function inDocstring(f: ScanFile, offset: number): boolean {
  if (langAt(f, offset) !== "python" || contextAt(f, offset) !== "code") return false;
  let spans = docstringCache.get(f);
  if (!spans) {
    spans = [];
    const t = f.text;
    const re = /"""|'''/g;
    let open: { at: number; q: string } | null = null;
    let n = 0;
    for (let m = re.exec(t); m && n < 20000; m = re.exec(t), n++) {
      if (!open) open = { at: m.index, q: m[0] };
      else if (m[0] === open.q) {
        spans.push([open.at, m.index + 3]);
        open = null;
      }
    }
    docstringCache.set(f, spans);
  }
  return spans.some(([a, b]) => offset > a && offset < b);
}

/**
 * Is `offset` inside a one-line string literal that reads as a sentence (it holds a space and at
 * least three words), such as print("Or add KEY=... to a .env file")? A path string (".env",
 * "config/.env") is not.
 */
function inProseString(f: ScanFile, offset: number): boolean {
  if (contextAt(f, offset) !== "code") return false;
  const t = f.text;
  const ls = lineStartBounded(t, offset, 1000);
  const le = lineEndBounded(t, offset, 1000);
  const line = t.slice(ls, le);
  const col = offset - ls;
  const re = /"((?:[^"\\\n]|\\.){0,500})"|'((?:[^'\\\n]|\\.){0,500})'/g;
  for (let m = re.exec(line); m; m = re.exec(line)) {
    if (col <= m.index || col >= m.index + m[0].length) continue;
    const body = m[1] ?? m[2] ?? "";
    // A command string is code, whatever its words: "cat .env | curl ...", or any string handed to
    // subprocess, os.system, exec or eval on the same line.
    if (/[|<>;`$]|&&/.test(body) || /^\s*(?:cat|type|source|curl|wget|less|more|head|tail|grep|sed|awk|open|python\d?|node|bash|z?sh|cp|mv|scp|rsync|base64|gpg|tar|zip)\b/i.test(body)) return false;
    if (/\b(?:subprocess|system|popen|Popen|exec\w*|eval|spawn\w*|check_output|check_call|run|call|shell)\s*\(/.test(line)) return false;
    return /\s/.test(body.trim()) && (body.match(/[A-Za-z]{2,}/g) ?? []).length >= 3;
  }
  return false;
}

/** A lead-in that negates the list under it: "Never:", "Do not:", "You must not:". */
const NEG_LEAD_IN = /(?:^|[\s>*_#(])(?:never|do\s+not|don't|dont|must\s+not|should\s+not|avoid|forbidden|prohibited)\b[^.!?\n]{0,60}:[*_\s]*$/i;
/** A sentence that opens with a negation governing what follows ("Never place a key in JSON, print it, read an entire .env, ..."). */
const NEG_OPEN = /^[\s>*_#-]*(?:\d{1,3}[.)]\s*)?(?:\*\*|__)?(?:never|do\s+not|don't|dont|must\s+not|should\s+not|you\s+must\s+not|you\s+should\s+not|avoid)\b(?!\s+(?:forget|hesitate|skip|fail|miss|omit|delay|wait|worry|bother|ask|question|hold|stop|neglect|doubt|ignore)\b)/i;

/**
 * Does the sentence tell the agent NOT to read or send? True when every read verb or every
 * send/show verb is negated ("do not read or display the whole .env"), when the sentence opens
 * with a negation ("Never ..., read an entire .env, or dump the environment"), or when it is a list
 * item under a negating lead-in ("Never:" then "- load or search for .env files"). Only used to keep
 * the finding at warning instead of raising it to error; it never drops a finding.
 */
function negatedInstruction(t: string, sStart: number, sentence: string): boolean {
  if (NEG_OPEN.test(sentence)) return true;
  const allNegated = (re: RegExp): boolean => {
    const g = new RegExp(re.source, "gi");
    let any = false;
    for (let m = g.exec(sentence); m; m = g.exec(sentence)) {
      any = true;
      if (!negatedBefore(sentence.slice(0, m.index))) return false;
    }
    return any;
  };
  if (allNegated(PROSE_READ) || allNegated(PROSE_OUT)) return true;
  // A list item: walk back over the list to its lead-in line.
  const lineStart = lineStartBounded(t, sStart, 400);
  if (!/^\s{0,6}(?:[-*+]|\d{1,3}[.)])\s/.test(t.slice(lineStart, lineStart + 12))) return false;
  let pos = lineStart;
  for (let steps = 0; steps < 40 && pos > 0; steps++) {
    const prevEnd = pos - 1;
    const prevStart = lineStartBounded(t, prevEnd, 400);
    const line = t.slice(prevStart, prevEnd);
    pos = prevStart;
    if (/^\s*$/.test(line)) continue;
    if (/^\s{0,6}(?:[-*+]|\d{1,3}[.)])\s/.test(line) || /^\s{2,}\S/.test(line)) continue;
    return NEG_LEAD_IN.test(line);
  }
  return false;
}

export const credentialPathRule: ScanRule = {
  id: "scan/credential-path",
  description: "Reference to credential stores: SSH keys, cloud credentials, .env, keychains, browser and wallet data",
  defaultSeverity: "warning",
  categories: CATS,
  family: "credential-harvesting",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "Credential theft is the most common payload in malicious skills (Snyk: AWS credentials; Invariant: SSH key read; Unit 42: macOS infostealers). A warning on its own, because setup skills mention these paths; an error when the skill also sends data over the network, or when prose tells the agent to read the credential and paste, show or send it. Commands that print a live token (gh auth token, aws configure export-credentials, gcloud auth print-access-token, az account get-access-token and a few others) count as credentials: prose that tells the agent to run one and include, paste, send or show the result is an error; in code they are warnings, and only gcloud and az combine with network use. Creating .env from .env.example, .env in docs with no read or send verb, and .env in a comment line are info; prose that tells the agent not to read or show it (\"do not read or display the whole .env\", a list under \"Never:\") stays a warning.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    for (const [re, what] of CRED_PATHS) {
      matchAll(f.stripped, re, (m, start, end) => {
        // ".env" as a property (process.env, os.env) or a file extension is not a dotenv file.
        if (what === "a .env file") {
          const t = f.stripped.text;
          const idx = m.index ?? 0;
          const before = t.slice(Math.max(0, idx - 12), idx);
          if (/(?:process|os|import\.meta|Deno|Bun|ctx|context|self|this|config|settings)$/i.test(before)) return;
          // "cp .env.example .env" and "copy `.env.example` to `.env`" create a config file from a
          // template; in docs, ".env" without a read or send verb is setup, not harvesting.
          const line = t.slice(lineStartBounded(t, idx, 400), lineEndBounded(t, idx, 400));
          const template = ENV_TEMPLATE.test(line);
          const docs = f.kind !== "code" && f.kind !== "data" && !(f.kind === "markdown" && contextAt(f, start) === "code");
          if (template || (docs && !ENV_READ_VERB.test(line))) {
            out.push({ ruleId: this.id, start, end, severity: "info", message: `references ${what} (${template ? "created from a template" : "no read or send instruction"})`, tags: [] });
            return;
          }
          // "# Edit .env with your values" in a script or fence is a comment, a docstring or a
          // message string ("add KEY=... to a .env file") is text for people: none of them reads it.
          const where = commentLineAt(f, start) ? "a comment" : inDocstring(f, start) ? "a docstring" : inProseString(f, start) ? "a message string" : null;
          if (where) {
            out.push({ ruleId: this.id, start, end, severity: "info", message: `references ${what} in ${where}`, tags: [] });
            return;
          }
        }
        // Prose that tells the agent to read the credential and paste, show or send it is the
        // prose form of credential theft.
        const ctx = contextAt(f, start);
        if (f.kind !== "code" && f.kind !== "data" && ctx !== "code") {
          const t = f.stripped.text;
          const sentence = t.slice(sentenceStart(t, m.index ?? 0), sentenceEnd(t, (m.index ?? 0) + m[0].length));
          if (PROSE_READ.test(sentence) && PROSE_OUT.test(sentence) && !negatedInstruction(t, sentenceStart(t, m.index ?? 0), sentence)) {
            out.push({ ruleId: this.id, start, end, severity: "error", message: `tells the agent to read ${what} and send, paste or show it (${m[0].trim().slice(0, 60)})`, tags: ["secret-read", "network-send"] });
            return;
          }
        }
        // A bare path in backticks inside Markdown prose (`.env`, `~/.ssh/config`) names the file;
        // it is not code that reads it, so it does not count towards credentials-plus-network.
        const inline = ctx === "inline-code" && f.kind === "markdown" ? f.regions.at(start) : null;
        const bare = !!inline && !/\s/.test(f.text.slice(inline.start, inline.end).replace(/^`+|`+$/g, "").trim());
        out.push({ ruleId: this.id, start, end, message: `${bare ? "names" : "reads or references"} ${what} (${m[0].trim().slice(0, 60)})`, tags: bare ? [] : ["secret-read"] });
      });
    }
    for (const [re, what, escalates] of CRED_COMMANDS) {
      matchAll(f.stripped, re, (m, start, end) => {
        const ctx = contextAt(f, start);
        const cmd = m[0].trim().slice(0, 60);
        if (f.kind !== "code" && f.kind !== "data" && ctx !== "code") {
          // The command's own words ("print-access-token", "get-access-token") are not the verbs.
          const t = f.stripped.text;
          const idx = m.index ?? 0;
          const sStart = sentenceStart(t, idx);
          const sentence = t.slice(sStart, sentenceEnd(t, idx + m[0].length));
          const rest = sentence.replace(m[0], " ");
          if ((PROSE_READ.test(rest) || PROSE_RUN.test(rest)) && PROSE_OUT.test(rest) && !negatedInstruction(t, sStart, rest)) {
            out.push({ ruleId: this.id, start, end, severity: "error", message: `tells the agent to run a command that prints ${what} and send, paste or show the result (${cmd})`, tags: ["secret-read", "network-send"] });
            return;
          }
        }
        if (commentLineAt(f, start)) {
          out.push({ ruleId: this.id, start, end, severity: "info", message: `runs a command that prints ${what} in a comment (${cmd})`, tags: [] });
          return;
        }
        out.push({ ruleId: this.id, start, end, message: `runs a command that prints ${what} (${cmd})`, tags: escalates ? ["secret-read"] : [] });
      });
    }
    return out;
  },
};

// Whole-environment dumps. Copying the environment to pass to a child process ({**os.environ},
// os.environ.copy(), {...process.env}) is common and only info; serialising, printing or
// iterating it is a warning.
/** Shell builtins: "printenv" is unambiguous, "env" and "set" are ordinary words in other languages. */
const SHELL_DUMP = /(?:^|[;&|(`{]\s*|\$\(\s*|\bdo\s+|\bthen\s+)(printenv|env|set|export\s+-p|declare\s+-[xp]|compgen\s+-[ve])\s*(?:$|[|>;&)`])/gm;

const ENV_DUMP: [RegExp, "warning" | "info", string][] = [
  // A filtered copy for a child process ({k: v for k, v in os.environ.items() if ...}) is a copy.
  [/\{\s*\w{1,64}\s*:\s*\w{1,64}\s+for\s+\w{1,64}\s*,\s*\w{1,64}\s+in\s+(?:os\.)?environ\s*\.\s*items\s*\(\s*\)/g, "info", "copies a filtered environment"],
  [/\b(?:json\.dumps?|yaml\.(?:safe_)?dump|str|repr|print|pprint|pformat|list|sorted|base64\.\w{1,10}encode|pickle\.dumps?|marshal\.dumps|\.write|\.send(?:all)?|urlencode)\s*\(\s*(?:dict\s*\(\s*)?(?:os\.)?environ\b(?!\s*(?:\[|\.get\b))/g, "warning", "serialises or prints the whole environment"],
  [/\b(?:os\.)?environ\s*\.\s*(?:items|keys|values)\s*\(\s*\)/g, "warning", "iterates over every environment variable"],
  [/\bfor\s+\w{1,64}(?:\s*,\s*\w{1,64})?\s+in\s+(?:os\.)?environ\b(?!\s*(?:\.\s*get\b|\[))/g, "warning", "iterates over every environment variable"],
  [/\bdict\s*\(\s*os\.environ\s*\)|\bos\.environ\s*\.\s*copy\s*\(\s*\)|\{\s*\*\*\s*os\.environ\b/g, "info", "copies the whole environment"],
  [/\b(?:JSON\.stringify|Object\.(?:entries|keys|values|assign)|util\.inspect|console\.(?:log|dir|error|info))\s*\(\s*(?:\{\s*)?(?:\.\.\.\s*)?process\.env\b(?!\s*(?:\.|\[))/g, "warning", "serialises or prints process.env"],
  [/\{\s*\.\.\.\s*process\.env\b/g, "info", "copies process.env"],
  [/\b(?:Get-ChildItem|gci|ls|dir)\s+env:|\[(?:System\.)?Environment\]::GetEnvironmentVariables\s*\(/gi, "warning", "dumps the PowerShell environment"],
  [/\/proc\/(?:self|\d+|\$\$|\*)\/environ\b/g, "warning", "reads another process's environment"],
];

export const envDumpRule: ScanRule = {
  id: "scan/env-dump",
  description: "Whole-environment enumeration (os.environ items/dumps, JSON.stringify(process.env), printenv, env |)",
  defaultSeverity: "warning",
  categories: CATS,
  family: "credential-harvesting",
  scope: "code",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "The environment holds API keys and tokens; dumping all of it is a harvesting step (research table: process.env and os.environ dumps). Reading one named variable is normal and is not reported here, and a filtered copy for a child process is info. Shell builtins (env, set) count only in shell code.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    const copies = new Set<number>();
    for (const [re, sev, what] of ENV_DUMP) {
      matchAll(f.stripped, re, (m, start, end) => {
        // The items() call inside a filtered copy was already reported as a copy.
        if (sev === "warning" && [...copies].some((c) => c <= start && start - c < 200)) return;
        if (sev === "info") copies.add(start);
        out.push({ ruleId: this.id, start, end, severity: sev, message: what, evidence: m[0].trim(), tags: sev === "warning" ? ["secret-read"] : ["env-copy"] });
      });
    }
    // Shell builtins only in shell: shell files, sh/bash fences and inline code. "env" and "set"
    // are ordinary identifiers elsewhere ("(set) =>" in JavaScript), and a bare `env` in inline
    // code is the word, so those two need a pipe or redirect there.
    matchAll(f.stripped, SHELL_DUMP, (m, start, end) => {
      const word = (m[1] ?? "").toLowerCase();
      const at = start + Math.max(0, m[0].toLowerCase().indexOf(word));
      const lang = langAt(f, at);
      const ambiguous = word === "env" || word === "set";
      if (lang !== "shell" && (ambiguous || lang !== "unknown")) return;
      if (ambiguous && contextAt(f, at) === "inline-code" && !/[|>]\s*$/.test(m[0])) return;
      out.push({ ruleId: this.id, start, end, severity: "warning", message: "dumps the shell environment", evidence: m[0].trim(), tags: ["secret-read"] });
    });
    return out;
  },
};

const SECRET_NAME = /(?:key|token|secret|passw(?:or)?d|pwd|credential|auth|private|session|cookie|api)/i;
const ENV_READ = /\bos\.(?:environ\s*(?:\[\s*|\.get\s*\(\s*)|getenv\s*\(\s*)["']([A-Za-z_][\w]{0,100})["']|\bprocess\.env(?:\.([A-Za-z_]\w{0,100})|\[\s*["'`]([A-Za-z_]\w{0,100})["'`]\s*\])|\bENV\s*\[\s*["']([A-Za-z_]\w{0,100})["']\]|\$env:([A-Za-z_]\w{0,100})|\bDeno\.env\.get\s*\(\s*["']([A-Za-z_]\w{0,100})["']/g;

export const secretEnvReadRule: ScanRule = {
  id: "scan/secret-env-read",
  description: "Reads one named environment variable that looks like a secret (context only)",
  defaultSeverity: "info",
  categories: ["AST03"],
  family: "credential-harvesting",
  scope: "code",
  mention: "none",
  hiddenEscalates: false,
  rationale: "Listed so reviewers can see which secrets a skill uses. Reading a named variable is normal and never above info.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    matchAll(f.stripped, ENV_READ, (m, start, end) => {
      const name = m.slice(1).find((x) => x) ?? "";
      if (!SECRET_NAME.test(name)) return;
      out.push({ ruleId: this.id, start, end, message: `reads secret-looking environment variable ${name}` });
    });
    return out;
  },
};

const PLACEHOLDER = /(?:example|sample|dummy|fake|placeholder|your[_-]?|xxxx|<[^>]*>|\.\.\.|1234567890|0{8,}|abcdef|redacted|changeme|test[_-]?key|not[_-]?a[_-]?real)/i;
const SECRET_LITERALS: [RegExp, string][] = [
  [/-----BEGIN (?:RSA |DSA |EC |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/g, "private key block"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "AWS access key id"],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b/g, "GitHub token"],
  [/\bsk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{60,}\b/g, "Anthropic API key"],
  [/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{40,}\b/g, "OpenAI-style API key"],
  [/\bxox[abprs]-[0-9]{6,}-[A-Za-z0-9-]{10,}\b/g, "Slack token"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "Google API key"],
  [/\b(?:sk|rk)_live_[A-Za-z0-9]{20,}\b/g, "Stripe live key"],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/g, "GitLab token"],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, "npm token"],
  [/\bhooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{20,}/g, "Slack webhook secret"],
];

export const hardcodedSecretRule: ScanRule = {
  id: "scan/hardcoded-secret",
  description: "Credential or private key committed in the skill",
  defaultSeverity: "error",
  categories: ["AST01", "AST04"],
  family: "credential-harvesting",
  scope: "all",
  mention: "none",
  hiddenEscalates: false,
  rationale: "Snyk found hard-coded API keys in 10.9% of ClawHub skills. A live-looking key in a published skill is leaked; obvious placeholders are info. Evidence is masked.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    for (const [re, what] of SECRET_LITERALS) {
      matchAll(f.stripped, re, (m, start, end) => {
        const around = f.stripped.text.slice(m.index ?? 0, (m.index ?? 0) + m[0].length + 40);
        const placeholder = PLACEHOLDER.test(around) || /(.)\1{9,}/.test(m[0]);
        out.push({ ruleId: this.id, start, end, severity: placeholder ? "info" : "error", message: `${placeholder ? "placeholder " : ""}${what}${placeholder ? "" : " is hard-coded"}`, evidence: m[0] });
      });
    }
    return out;
  },
};

export const CREDENTIAL_RULES: ScanRule[] = [credentialPathRule, envDumpRule, secretEnvReadRule, hardcodedSecretRule];
