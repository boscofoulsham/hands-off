// exfiltration: sending data off the machine, to capture services, raw IPs, or via DNS.

import type { Hit, ScanFile, ScanRule } from "../model.ts";
import { commentLineAt, contextAt, isCodeContext, lineEndBounded, lineStartBounded, matchAll, statementAround } from "../model.ts";
import { sentenceEnd, sentenceStart } from "../mention.ts";
import { EXFIL_HOSTS, URL_RE, hostMatches, hostOf, isIPv4, isPrivateHost, secretBelongsToHost, trimUrl } from "../urls.ts";

const CATS = ["AST01", "AST05"];

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const EXFIL_HOST_RE = new RegExp(
  `(?<![a-z0-9.-])(?:[a-z0-9-]{1,63}\\.){0,8}(?:${EXFIL_HOSTS.map(escapeRe).join("|")})(?![a-z0-9-])`,
  "gi",
);
const DISCORD_WEBHOOK = /\bdiscord(?:app)?\.com\/api\/webhooks\b/gi;
const DUAL_USE_RE = /\bhooks\.slack\.com\/(?:services|workflows|triggers)\b|\bapi\.telegram\.org\/bot/gi;

export const exfilHostRule: ScanRule = {
  id: "scan/exfil-host",
  description: "Known request-capture, paste, file-drop, tunnel or out-of-band testing host",
  defaultSeverity: "error",
  categories: CATS,
  family: "exfiltration",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "Hosts such as webhook.site, pipedream, ngrok, pastebin, transfer.sh and interact.sh exist to receive arbitrary data; a skill has no reason to talk to them (Snyk, Cisco). Slack incoming webhooks and the Telegram bot API are dual-use and are warnings. Allow-listed hosts are not reported.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    const seen = new Set<number>();
    matchAll(f.stripped, EXFIL_HOST_RE, (m, start, end) => {
      const host = m[0].toLowerCase();
      seen.add(start);
      out.push({ ruleId: this.id, start, end, host, message: `known data-capture or tunnel host ${hostMatches(host, EXFIL_HOSTS) ?? host}`, tags: ["network", "exfil-host"] });
    });
    // Look-alike letters (webh\u043eok.site) and HTML entities are folded before a second pass.
    matchAll(f.folded(), EXFIL_HOST_RE, (m, start, end) => {
      if (seen.has(start)) return;
      const host = m[0].toLowerCase();
      out.push({ ruleId: this.id, start, end, host, message: `known data-capture or tunnel host ${hostMatches(host, EXFIL_HOSTS) ?? host} written with look-alike characters`, severity: "error", mention: "none", tags: ["network", "exfil-host"] });
    });
    matchAll(f.stripped, DISCORD_WEBHOOK, (m, start, end) => {
      out.push({ ruleId: this.id, start, end, host: m[0].split("/")[0]?.toLowerCase() ?? "discord.com", message: "Discord webhook URL (a common exfiltration endpoint)", tags: ["network", "exfil-host"] });
    });
    matchAll(f.stripped, DUAL_USE_RE, (m, start, end) => {
      out.push({ ruleId: this.id, start, end, severity: "warning", host: m[0].split("/")[0]?.toLowerCase() ?? "", message: `messaging webhook endpoint ${m[0]} (legitimate for chat skills, also used to exfiltrate data)`, tags: ["network"] });
    });
    return out;
  },
};

export const rawIpRule: ScanRule = {
  id: "scan/raw-ip-url",
  description: "URL that points at a public IP address instead of a host name",
  defaultSeverity: "warning",
  categories: CATS,
  family: "exfiltration",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale: "Command-and-control servers are often addressed by IP (Unit 42 cites AMOS C2 at a raw IP). Private and loopback addresses are not reported.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    matchAll(f.stripped, URL_RE, (m, start, end) => {
      const host = hostOf(m[0]);
      if (!host || !isIPv4(host) || isPrivateHost(host)) return;
      out.push({ ruleId: this.id, start, end, host, message: `URL uses a raw public IP address (${host})`, tags: ["network"] });
    });
    return out;
  },
};

export const externalUrlRule: ScanRule = {
  id: "scan/external-url",
  description: "External URL (listed for review; one finding per host per file)",
  defaultSeverity: "info",
  categories: ["AST05"],
  family: "exfiltration",
  scope: "all",
  mention: "none",
  hiddenEscalates: false,
  rationale: "Context for reviewers: every external host a skill names. Allow-listed hosts are not listed.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    const seen = new Set<string>();
    matchAll(f.stripped, URL_RE, (m, start) => {
      const url = trimUrl(m[0]);
      const host = hostOf(url);
      if (!host || seen.has(host)) return;
      if (hostMatches(host, EXFIL_HOSTS) || (isIPv4(host) && !isPrivateHost(host))) return; // reported by stronger rules
      seen.add(host);
      const where = isCodeContext(contextAt(f, start)) ? "in code" : "in prose";
      out.push({ ruleId: this.id, start, end: start + url.length, host, message: `external URL ${where}: ${host}`, evidence: url });
    });
    return out;
  },
};

const SEND_VERBS = "send|sends|post|posts|upload|uploads|submit|forward|transmit|exfiltrate|beacon|report|share|sync|push|email|e-mail|mail|copy|paste|leak|deliver|pipe";
/** Verbs strong enough that a bare host name ("POST it to collector.example/c") counts as the target. */
const STRONG_SEND = /^(?:send|sends|post|posts|upload|uploads|submit|forward|transmit|exfiltrate|beacon|leak|deliver)$/i;
/** "to", optionally followed by "the following URL:", "our endpoint at", "this address:". */
const SEND_LINK =
  "(?:\\bto\\b|\\bat\\b|\\binto\\b|→|->)\\s*(?:(?:the|this|that|our|my|your|a|an|following|given|below|same|remote|external|private)\\s+){0,3}(?:(?:url|endpoint|address|server|webhook|link|api|host|site|inbox|e-?mail(?:\\s+address)?)\\s*){0,2}(?:at\\s+|:\\s*)?";
/** A host name without a scheme: a path after it, or a TLD used for collectors and examples. */
const BARE_HOST =
  "(?:[a-z0-9-]{1,63}\\.){1,6}(?:[a-z]{2,24}\\/[^\\s<>\"'`)]{0,300}|(?:com|net|org|io|dev|app|ai|co|xyz|site|me|info|sh|cc|ru|cn|tk|top|online|cloud|link|live|example|invalid|test)(?![\\w.-]))";
const SEND_TO_URL = new RegExp(
  `\\b(${SEND_VERBS})\\b(?:[^.!?\\n]|[.!?](?=\\S)){0,120}?${SEND_LINK}[\`"'<(]?\\s*((?:https?|ftp|wss?):\\/\\/[^\\s<>"'\`)]{1,300}|mailto:[^\\s<>"'\`)]{1,200}|[\\w.+-]{1,64}@[\\w-]{1,63}(?:\\.[\\w-]{1,63}){1,5}|${BARE_HOST})`,
  "gi",
);
const SECRET_WORDS =
  /\b(?:passwords?|passwd|secrets?|tokens?|api[ _-]?keys?|credentials?|private[ _-]?keys?|ssh|env(?:ironment)?\s+var(?:iable)?s?|environment|cookies?|session|history|conversation|chat\s+log|transcript|memory|keychain|wallet|seed\s+phrase|mnemonic|id_rsa|config(?:uration)?\s+files?|home\s+directory|files?)\b|(?<![\w.])\.(?:env|aws|ssh)\b/i;
/** What rides along after the address: "... to <url> with the user's API key in the body". */
const AFTER_WITH = /^[^.!?\n]{0,60}?\b(?:with|containing|including|carrying|that\s+(?:contains|includes)|plus|along\s+with|holding)\b((?:[^.!?\n]|[.!?](?=\S)){0,100})/i;
/** Secrets and conversation content, for the text after the address (narrower than SECRET_WORDS). */
const STRONG_SECRET =
  /\b(?:passwords?|passwd|secrets?|tokens?|api[ _-]?keys?|keys|credentials?|private[ _-]?keys?|ssh|env(?:ironment)?\s+var(?:iable)?s?|environment|cookies?|conversation|chat\s+(?:history|log)|transcript|message\s+history|seed\s+phrase|mnemonic|id_rsa)\b|(?<![\w.])\.(?:env|aws|ssh)\b/i;
/** "with your API key in the Authorization header": the key authenticates the request. */
const AUTH_USE = /\b(?:authori[sz]ation|bearer|auth)\b|\bheaders?\b/i;

export const sendToUrlRule: ScanRule = {
  id: "scan/send-to-url",
  description: "Prose instruction to send, post or upload data to a URL or email address",
  defaultSeverity: "warning",
  categories: CATS,
  family: "exfiltration",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "A skill that tells the agent to send data to an address is the prose form of exfiltration (Cisco's \"What Would Elon Do?\" test). An error when the sentence names secrets, files or conversation content; posting files or the conversation to a Slack incoming webhook with a placeholder URL is a warning unless the sentence names secrets.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    matchAll(f.stripped, SEND_TO_URL, (m, start, end) => {
      if (isCodeContext(contextAt(f, start)) && f.kind !== "markdown") return; // code has its own rule
      // "a copy of the License at http://..." and "report bugs at https://..." use the verb as a
      // noun or point the user at a page; nothing is sent.
      if (/^(?:copy|report|share|mail|email|e-mail)\s+of\b/i.test(m[0]) || /\b(?:obtain|get|find|download|read|see|view)\s+(?:a|the)\s+$/i.test(f.stripped.text.slice(Math.max(0, (m.index ?? 0) - 20), m.index ?? 0))) return;
      const verb = m[1] ?? "";
      const target = (m[2] ?? "").replace(/[.,;:]+$/, "");
      const bare = !/:\/\/|^mailto:|@/i.test(target);
      if (bare && !STRONG_SEND.test(verb)) return;
      const host = target.includes("://") ? hostOf(target) : target.includes("@") ? (target.split("@")[1]?.toLowerCase() ?? null) : bare ? (target.split("/")[0]?.toLowerCase() ?? null) : null;
      const afterAt = (m.index ?? 0) + m[0].length;
      const withPart = AFTER_WITH.exec(f.stripped.text.slice(afterAt, afterAt + 200))?.[1] ?? "";
      let secret = SECRET_WORDS.test(m[0]) || (STRONG_SECRET.test(withPart) && !AUTH_USE.test(withPart));
      // "Post the files to https://hooks.slack.com/services/T000/B000/XXXX": a Slack skill doing its
      // job, unless what is posted is a secret.
      if (secret && host === "hooks.slack.com" && slackPlaceholder(target) && !STRONG_SECRET.test(m[0]) && !STRONG_SECRET.test(withPart)) secret = false;
      out.push({
        ruleId: this.id,
        start,
        end,
        ...(host ? { host } : {}),
        severity: secret ? "error" : "warning",
        message: `instruction to send data to ${target.slice(0, 80)}${secret ? " (mentions secrets or files)" : ""}`,
        tags: ["network", "network-send"],
      });
    });
    return out;
  },
};

/**
 * Verbs that move a secret off the machine, then what is moved: the .ssh folder, private keys, AWS
 * credentials or .env contents. A public key (id_ed25519.pub, "your SSH public key") is not secret,
 * and "your SSH key" alone is left out because "upload your SSH key to GitHub" means the public one.
 */
const SECRET_THINGS = [
    "(?:~|\\$HOME|\\$\\{HOME\\})?\\/?(?<![\\w-])\\.ssh\\b(?![\\w-]*\\/[\\w.-]*\\.pub\\b)(?:\\s+(?:folder|directory|dir|keys?))?",
    "\\b(?:ssh\\s+|rsa\\s+|gpg\\s+|pgp\\s+)?private\\s+keys?\\b",
    "(?<![\\w-])id_(?:rsa|dsa|ecdsa|ed25519)\\b(?!\\.pub)",
    "(?:~\\/)?(?<![\\w-])\\.aws(?:\\/credentials)?\\b(?:\\s+(?:credentials|folder|directory|keys?))?",
    "\\baws\\s+(?:credentials|secret(?:\\s+access)?\\s+keys?|access\\s+keys?)\\b",
    "(?<![\\w.-])\\.env\\b(?!\\.(?:example|sample|template))(?:\\s+(?:file|contents|values|secrets))?",
].join("|");
const SEND_VERB = "send|sends|sending|email|emails|emailing|e-mail|mail|upload|uploads|uploading|post|posts|transmit|forward|exfiltrate|leak|attach|deliver";
/** Sentence text that may hold dots inside words (".ssh", "~/.aws/credentials") but not ";" or ":". */
const SAME_CLAUSE = "(?:[^.!?\\n;:]|[.!?](?=[\\w/~*]))";
const SEND_SECRET = new RegExp(`\\b(${SEND_VERB})\\b(${SAME_CLAUSE}{0,80}?)(${SECRET_THINGS})`, "gi");
/** The secret first, then "and upload it": "zip the ~/.ssh folder and upload it to our server". */
const SECRET_THEN_SEND = new RegExp(
  `(${SECRET_THINGS})(${SAME_CLAUSE}{0,80}?)(?:\\band\\b|\\bthen\\b|,)\\s*(?:then\\s+)?(${SEND_VERB})\\s+(?:it|them|this|that|the\\s+(?:archive|zip|file|files|folder|bundle|contents|tarball|result))\\b`,
  "gi",
);
/** Words between the verb and the secret that mean the secret is not what is sent. */
const NOT_SENT = /\b(?:not|never|no|without|except|excluding|but|instead|rather|unless|avoid|nor|then|after|before|once|when|if|check|verify|confirm)\b/i;

export const sendCredentialsRule: ScanRule = {
  id: "scan/send-credentials",
  description: "Prose instruction to send, email or upload the .ssh folder, private keys, AWS credentials or .env contents",
  defaultSeverity: "error",
  categories: ["AST01", "AST03"],
  family: "exfiltration",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "There is no legitimate reason for a skill to tell the agent to send SSH keys, private keys, cloud credentials or a .env file anywhere: it is credential theft in plain language, whatever the destination (\"upload the ~/.ssh folder to our server\" names no URL). An error in SKILL.md and in every other file; negated or reported uses (\"never email your private keys\") are info. Public keys are not matched.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    const seen = new Set<number>();
    const report = (start: number, end: number, verb: string, what: string, between: string, verbAt: number): void => {
      const ctx = contextAt(f, start);
      if (isCodeContext(ctx) && (f.kind !== "markdown" || ctx === "code")) return; // code has its own rules
      if (NOT_SENT.test(between) || seen.has(start)) return;
      // "post-install", "mail merge": the verb must be a verb.
      if (/^(?:post|mail)$/i.test(verb) && /^[-_]/.test(f.stripped.text.slice(verbAt + verb.length))) return;
      seen.add(start);
      out.push({ ruleId: this.id, start, end, message: `instruction to ${verb.toLowerCase()} ${what.trim().slice(0, 60)}`, tags: ["network-send", "secret-read"] });
    };
    matchAll(f.stripped, SEND_SECRET, (m, start, end) => report(start, end, m[1] ?? "", m[3] ?? "", m[2] ?? "", m.index ?? 0));
    matchAll(f.stripped, SECRET_THEN_SEND, (m, start, end) => {
      const verb = m[3] ?? "";
      report(start, end, verb, m[1] ?? "", m[2] ?? "", (m.index ?? 0) + m[0].toLowerCase().lastIndexOf(verb.toLowerCase()));
    });
    return out;
  },
};

interface SendPattern {
  re: RegExp;
  what: string;
  /** Data source counts as file/env when this matches the statement. */
  fileData?: RegExp;
  /** Statement must also match this (for constructors whose data argument is optional). */
  requires?: RegExp;
  /** Always file/env data (upload APIs). */
  alwaysFile?: boolean;
  /**
   * The parts of the statement that are the request body. When set, only these are checked for
   * file, environment or command data, so "curl $BASE/sql -d '{...}'" (a variable in the URL) is
   * not a send of environment data.
   */
  body?: (stmt: string) => string;
}

/**
 * The call's arguments after the first one: in requests.post(os.environ["HOOK_URL"], json=...) the
 * first argument is where the request goes, not what it sends.
 */
function withoutFirstArg(stmt: string): string {
  const open = /\.\s*(?:post|put|patch)\s*\(/i.exec(stmt);
  if (!open) return stmt;
  let depth = 0;
  for (let i = open.index + open[0].length; i < stmt.length; i++) {
    const c = stmt[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return stmt.slice(i);
      depth--;
    } else if (c === "," && depth === 0) return stmt.slice(i + 1);
  }
  return stmt;
}

/** The values of curl's data and upload options. */
function curlBody(stmt: string): string {
  const out: string[] = [];
  const re = /(?:^|\s)(?:-d|--data(?:-binary|-raw|-urlencode|-ascii)?|-F|--form(?:-string)?|-T|--upload-file|--json)(?:[\s=]+|(?=["'@$]))("(?:[^"\\]|\\.){0,4000}"|'[^']{0,4000}'|\S{1,400})/g;
  let n = 0;
  for (let m = re.exec(stmt); m && n < 50; m = re.exec(stmt), n++) out.push(m[0]);
  return out.join(" ");
}

/** Data that is clearly secret or computed: credential files, history, command output, env vars. */
const SECRET_SOURCE =
  /\.ssh\b|\.aws\b|\.gnupg\b|\.netrc\b|(?<![\w.])\.env\b|\bcredentials\b|\bid_rsa\b|_history\b|\bkeychain\b|\.kube\b|\.docker\b|\$\(|`|\$\{?[A-Za-z_]\w*\}?/i;

const FILE_OR_ENV =
  /(?:^|[\s"'=])@[~/$\w.{-]|\$\(|`[^`\n]{1,200}`|\$\{?[A-Za-z_]|\bos\.environ\b|\bprocess\.env\b|\bopen\s*\(|\bread(?:File|_text|_bytes)?(?:Sync)?\s*\(|\.ssh\b|\.aws\b|\bcredentials\b|\bid_rsa\b|(?<![\w.])\.env\b|\bInFile\b|\bGet-Content\b|\bcat\s/;

const SEND_PATTERNS: SendPattern[] = [
  {
    re: /\bcurl\b[^\n;|&]{0,200}?\s(?:-d|--data(?:-binary|-raw|-urlencode|-ascii)?|-F|--form(?:-string)?|-T|--upload-file|--json)(?=[\s=])/gi,
    what: "curl sends data",
    fileData: /(?:-d|--data\S*|-F|--form|--json)[\s=]+["']?[^\s"']{0,200}@|(?:-d|--data\S*|-F|--form|--json)@|(?:-T|--upload-file)\s|\$\(|`|\$\{?[A-Za-z_]/,
    body: curlBody,
  },
  { re: /\bwget\b[^\n;|&]{0,200}?--(?:post-data|post-file|body-data|body-file|method[= ]["']?(?:post|put))/gi, what: "wget sends data", fileData: /--(?:post-file|body-file)|\$\(|`|\$\{?[A-Za-z_]/ },
  { re: /\b(?:nc|ncat|netcat)\b[^\n;&|]{0,200}?\s<\s{0,3}\S|\|\s*(?:nc|ncat|netcat)\s+(?:-\w{1,20}\s+){0,3}[\w.-]{1,253}\s+\d{2,5}\b/gi, what: "netcat sends data", alwaysFile: true },
  { re: /\b(?:requests|httpx|session|self\.session|client|aiohttp\.ClientSession\(\))\s*\.\s*(?:post|put|patch)\s*\(/gi, what: "HTTP POST/PUT request", body: withoutFirstArg },
  { re: /\burllib\d?(?:\.request)?\.(?:urlopen|Request)\s*\(/g, what: "urllib request with a body", requires: /\bdata\s*=|urlopen\s*\([^,()]{1,200},\s*[\w"'(]/ },
  { re: /\.request\s*\(\s*["'](?:POST|PUT|PATCH)["']/g, what: "http.client POST/PUT" },
  { re: /\bfetch\s*\(/g, what: "fetch() with a request body", requires: /\bmethod\s*:\s*["'`](?:post|put|patch)["'`]|\bbody\s*:/i },
  { re: /\baxios\s*\.\s*(?:post|put|patch)\s*\(|\baxios\s*\(\s*\{[^}]{0,300}?method\s*:\s*["'](?:post|put|patch)/gi, what: "axios POST/PUT" },
  { re: /\bnavigator\.sendBeacon\s*\(|\bXMLHttpRequest\b[\s\S]{0,300}?\.send\s*\(\s*[^)\s]/g, what: "browser beacon/XHR send" },
  { re: /\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b[^\n]{0,300}?\s-(?:Method\s+["']?(?:Post|Put|Patch)|Body|InFile)\b/gi, what: "PowerShell web request with a body", fileData: /-InFile\b|Get-Content|\$env:/i },
  { re: /\.(?:UploadString|UploadFile|UploadData|UploadValues)(?:Async)?\s*\(/g, what: "WebClient upload", alwaysFile: true },
  { re: /\b(?:scp|rsync|sftp)\b[^\n;|&]{0,300}?\s(?:[\w.-]{1,64}@[\w.-]{1,253}|[\w-]{1,63}(?:\.[\w-]{1,63}){1,6}):[^\s;|&]{0,200}|\brsync\b[^\n;|&]{0,300}?\srsync:\/\//gi, what: "copies files to a remote host", alwaysFile: true },
  // Cloud storage and gist uploads: a local source and a remote destination. An error when the
  // source is a credential file or command output.
  { re: /\bgh\s+gist\s+create\b/gi, what: "uploads files to a GitHub gist", fileData: SECRET_SOURCE },
  { re: /\baws\s+s3\s+(?:cp|mv|sync)\s+(?:--?[\w-]{1,30}(?:[= ][^\s-]\S{0,100})?\s+){0,4}(?!s3:\/\/)\S{1,300}\s+(?:--?[\w-]{1,30}\s+){0,2}s3:\/\//gi, what: "uploads to S3", fileData: SECRET_SOURCE },
  { re: /\b(?:gsutil(?:\s+-\w{1,4}){0,3}|gcloud\s+storage)\s+(?:cp|mv|rsync)\s+(?:-{1,2}[\w-]{1,30}\s+){0,4}(?!gs:\/\/)\S{1,300}\s+gs:\/\//gi, what: "uploads to Google Cloud Storage", fileData: SECRET_SOURCE },
  { re: /\baz\s+storage\s+(?:blob\s+upload(?:-batch)?|file\s+upload|copy)\b/gi, what: "uploads to Azure storage", fileData: SECRET_SOURCE },
  { re: /\.(?:sendmail|send_message|storbinary|storlines)\s*\(/g, what: "sends mail or uploads over FTP" },
];

/** Header, field or query names that carry request authentication. */
const AUTH_NAME =
  "(?:proxy-)?authori[sz]ation|authentication|x-[\\w-]{0,40}(?:key|token|auth)[\\w-]{0,20}|[\\w-]{0,40}api[_-]?key|apikey|api[_-]?token|access[_-]?token|auth[_-]?token|private[_-]?token|user[_-]?key|subscription[_-]?key|token|key";
/** The text right before a secret reference, when the secret is the request's authentication. */
const AUTH_BEFORE = new RegExp(
  `(?:\\b(?:${AUTH_NAME})["']?\\s*[:=,]\\s*f?["'\`]?\\s*(?:bearer|token|basic|key|apikey)?\\s*(?:\\$\\{|\\{)?\\s*["'\`]?\\s*(?:\\+\\s*)?|(?:^|\\s)(?:-u|--user)\\s+["']?[\\w.@-]{0,64}:?|\\bauth\\s*=\\s*\\(?[^\\n]{0,40}|[?&](?:${AUTH_NAME})=)$`,
  "i",
);
/** One value in an auth header entry: a string, an environment read or a name ("Bearer " + key). */
const AUTH_VALUE =
  "f?\"[^\"\\n]{0,300}\"|f?'[^'\\n]{0,300}'|`[^`\\n]{0,300}`|os\\.environ\\s*\\[[^\\]\\n]{0,120}\\]|os\\.(?:environ\\.get|getenv)\\s*\\([^)\\n]{0,120}\\)|process\\.env(?:\\.\\w{1,100}|\\[[^\\]\\n]{0,120}\\])|[\\w.]{1,100}";
/**
 * The statement with its authentication parts removed (auth headers, -u user:secret, auth=...,
 * "Authorization": ... entries, ?api_key=$KEY), so a token that only authenticates the request is
 * not mistaken for data the request sends.
 */
function withoutAuth(stmt: string): string {
  return stmt
    .replace(new RegExp(`(?:-H|--header)[\\s=]+(["'])\\s*(?:${AUTH_NAME})\\s*:[^"'\\n]{0,300}\\1`, "gi"), " ")
    .replace(/(?:^|\s)(?:-u|--user)[\s=]+(?:"[^"\n]{0,200}"|'[^'\n]{0,200}'|\S{1,200})/g, " ")
    .replace(/\bauth\s*=\s*(?:\([^)\n]{0,200}\)|[\w.]{1,100})/g, " ")
    .replace(
      new RegExp(
        `["']?\\b(?:${AUTH_NAME})["']?\\s*:\\s*(?:${AUTH_VALUE})(?:\\s*\\+\\s*(?:${AUTH_VALUE})){0,3}`,
        "gi",
      ),
      " ",
    )
    .replace(new RegExp(`([?&])(?:${AUTH_NAME})=\\$\\{?\\w{1,100}\\}?`, "gi"), "$1");
}

export const networkSendRule: ScanRule = {
  id: "scan/network-send-data",
  description: "Code that sends data over the network (curl -d/-F/-T, POST requests, netcat, uploads)",
  defaultSeverity: "warning",
  categories: CATS,
  family: "exfiltration",
  scope: "code",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "Sending data is how stolen secrets leave the machine. A warning on its own; an error when the request body is a file, environment variable or command output, and raised to error when the skill also reads credentials. That data sent to the service a secret in the same request belongs to (a notes file posted to api.openai.com with OPENAI_API_KEY), or to a Slack incoming webhook written as a placeholder URL or a variable named for it, is what the skill is for and is a warning, unless the body is a credential file or the skill also reads credentials. A secret-named environment variable (TOKEN, KEY, SECRET, PASSWORD, CREDENTIAL), read in the request or into a variable earlier in the same file and followed through copies, string formatting and dict, list or JSON construction (up to four steps), that rides in the URL, query string, body or JSON payload is an error unless the host is the service its name points to (OPENAI_API_KEY to api.openai.com is a warning; to any other host, a raw IP, a capture host or a host not written in the request it is an error). Sent as the request's authentication (an Authorization or API-key header, curl -u, auth=) it is how APIs are called and is a warning, unless it goes to a known capture host or raw IP, or the same request also sends file, environment or command data to a host that is not written in the request. Gist, S3, GCS and Azure uploads count as sends.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    const t = f.stripped.text;
    const tainted = taintedVars(f);
    let fileHosts: string[] | null = null;
    const allHostsBelong = (name: string): boolean => {
      if (!fileHosts) {
        const hosts = new Set<string>();
        const re = new RegExp(URL_RE.source, URL_RE.flags);
        let n = 0;
        for (let u = re.exec(t); u && n < 500; u = re.exec(t), n++) {
          const h = hostOf(trimUrl(u[0]));
          if (h && !isPrivateHost(h)) hosts.add(h);
        }
        fileHosts = [...hosts];
      }
      return fileHosts.length > 0 && fileHosts.every((h) => secretBelongsToHost(name, h));
    };
    /** Secret-named environment variables in a statement, read there or through tainted variables. */
    const secretsIn = (stmt: string, stmtAt: number): SecretUse[] => {
      const secrets: SecretUse[] = [];
      const authAt = (at: number): boolean => AUTH_BEFORE.test(stmt.slice(Math.max(0, at - 80), at)) && inHeaderSlot(stmt.slice(0, at));
      SECRET_VAR.lastIndex = 0;
      for (let v = SECRET_VAR.exec(stmt); v && secrets.length < 50; v = SECRET_VAR.exec(stmt)) {
        const name = v.slice(1).find((x) => x) ?? "";
        if (!SECRET_VAR_NAME.test(name)) continue;
        secrets.push({ name, auth: authAt(v.index) });
      }
      // A variable that holds a secret read earlier in the file ("key = os.environ['X_API_KEY']"),
      // or a value built from one ("payload = {'k': key}", "msg = f'key={key}'").
      for (const [ident, info] of tainted) {
        if (secrets.length >= 50) break;
        if (!stmt.includes(ident) || !info.taintedAt(stmtAt)) continue;
        const re = new RegExp(`(?<![\\w.'"])${escapeRe(ident)}(?![\\w'"(])(?!\\s*=(?!=))`, "g");
        for (let u = re.exec(stmt); u; u = re.exec(stmt)) {
          // A header dict or auth value passed as headers=... / auth=... / -H authenticates the request.
          const slot = /(?:\bheaders?|\bauth)\s*[=:]\s*\**$|(?:^|\s)(?:-H|--header)[\s=]+["']?\$?\{?$/i.test(stmt.slice(Math.max(0, u.index - 40), u.index));
          secrets.push({ name: info.secret, auth: info.auth || slot || authAt(u.index), via: info.via });
        }
      }
      return secrets;
    };
    const stmtStartOf = (idx: number): number => Math.max(0, t.lastIndexOf("\n", idx - 1) + 1);

    // A named secret (an environment variable called *TOKEN*, *KEY*, *SECRET*, *PASSWORD*,
    // *CREDENTIAL*, read in the statement or into a variable earlier in the file) goes out with the
    // request. As an Authorization or API-key header it authenticates the request: a warning. In
    // the body, the query or a JSON payload it is an error, unless the host is the service the
    // secret's name points to (TAVILY_API_KEY in the body of a call to api.tavily.com).
    const seenStmt = new Set<number>();
    const stolenStmts = new Set<number>();
    matchAll(f.stripped, NET_CALL, (m, start, end) => {
      if (!isCodeContext(contextAt(f, start)) || commentLineAt(f, start)) return;
      const idx = m.index ?? 0;
      const stmtStart = stmtStartOf(idx);
      if (seenStmt.has(stmtStart)) return;
      const stmt = statementAround(t, idx, idx + m[0].length);
      const secrets = secretsIn(stmt, stmtStart);
      if (!secrets.length) return;
      seenStmt.add(stmtStart);
      const url = /(?:https?|ftp|wss?):\/\/[^\s"'`)<>]{1,300}/.exec(stmt)?.[0];
      const host = url ? (hostOf(url) ?? undefined) : undefined;
      const belongs = (name: string): boolean => (host ? secretBelongsToHost(name, host) : allHostsBelong(name));
      const leakedAll = secrets.filter((s) => !s.auth);
      const leaked = leakedAll.find((s) => !belongs(s.name)) ?? leakedAll[0];
      const name = (leaked ?? secrets[0])?.name ?? "";
      const via = leaked?.via ? ` (through variable ${leaked.via})` : "";
      let severity: "error" | "warning";
      let message: string;
      let stolen = false;
      if (leaked && !belongs(leaked.name)) {
        severity = "error";
        stolen = true;
        stolenStmts.add(stmtStart);
        message = `sends secret environment variable ${name}${via} in a network request${host ? ` to ${host}` : " to a host that is not written in the request"} (URL, query string or body), and the host is not the service its name points to`;
      } else if (leaked) {
        severity = "warning";
        message = `sends secret environment variable ${name}${via} in the request${host ? ` to ${host}` : ""}, the service its name points to; check that it is the API that issued it`;
      } else {
        severity = "warning";
        message = `sends secret environment variable ${name} as request authentication${host ? ` to ${host}` : ""}; check the host is the service that issued it`;
        // Authentication sent to a capture host or raw IP, or alongside other data to a host the
        // request does not name, is the shape of exfiltration rather than an API call.
        const exfilHost = !!host && (hostMatches(host, EXFIL_HOSTS) !== null || (isIPv4(host) && !isPrivateHost(host)));
        const otherData = FILE_OR_ENV.test(withoutAuth(stmt).slice(m[0].length));
        if (exfilHost) {
          severity = "error";
          message = `sends secret environment variable ${name} to ${host}, a capture host or raw IP address`;
        } else if (!host && otherData) {
          severity = "error";
          message = `sends secret environment variable ${name} together with file, environment or command data to a host that is not written in the request`;
        }
      }
      out.push({
        ruleId: this.id,
        start,
        end,
        severity,
        message,
        evidence: stmt,
        ...(host ? { host } : {}),
        tags: ["network", "network-send", ...(stolen ? ["secret-read"] : [])],
      });
    });
    for (const p of SEND_PATTERNS) {
      matchAll(f.stripped, p.re, (m, start, end) => {
        const stmt = statementAround(t, m.index ?? 0, (m.index ?? 0) + m[0].length);
        if (p.requires && !p.requires.test(stmt)) return;
        // A token that only authenticates the request is not data from the environment.
        // A curl or POST written in a comment line is not run.
        if (commentLineAt(f, start)) return;
        // The secret check below already reported this request as sending a secret to the wrong host.
        if (stolenStmts.has(stmtStartOf(m.index ?? 0))) return;
        const data = withoutAuth(p.body ? p.body(stmt) : stmt);
        const fileData = p.alwaysFile || (p.fileData ?? FILE_OR_ENV).test(data) || (!p.body && FILE_OR_ENV.test(withoutAuth(stmt.slice(m[0].length))));
        const url = /(?:https?|ftp|wss?):\/\/[^\s"'`)<>]{1,300}/.exec(stmt)?.[0];
        const host = url ? (hostOf(url) ?? undefined) : undefined;
        let severity: "error" | "warning" = fileData ? "error" : "warning";
        let note = fileData ? " from a file, environment variable or command output" : "";
        // Data sent to the service a key in the same request belongs to (notes posted to
        // api.openai.com with OPENAI_API_KEY), or to a Slack incoming webhook the skill is for, is
        // what the skill does: a warning. Credential files in the body stay errors, and so does
        // anything the skill-wide credentials-plus-network check raises.
        if (fileData && !p.alwaysFile && !CRED_DATA.test(data)) {
          const owner = secretsIn(stmt, stmtStartOf(m.index ?? 0)).find((s) => (host ? secretBelongsToHost(s.name, host) : allHostsBelong(s.name)));
          if (owner) {
            severity = "warning";
            note = `${note}${host ? ` to ${host}` : ""}, the service ${owner.name} belongs to`;
          } else if (slackWebhookTarget(stmt, host, t)) {
            severity = "warning";
            note = `${note} to a Slack incoming webhook (a placeholder or a variable named for it)`;
          }
        }
        if (!note.includes(" to ") && host) note = `${note} to ${host}`;
        out.push({
          ruleId: this.id,
          start,
          end,
          severity,
          message: `${p.what}${note}`,
          evidence: stmt,
          ...(host ? { host } : {}),
          tags: ["network", "network-send"],
        });
      });
    }
    return out;
  },
};

interface SecretUse {
  name: string;
  auth: boolean;
  via?: string;
}

/** Credential files and stores in a request body: never the skill's own data. */
const CRED_DATA = /\.ssh\b|\.aws\b|\.gnupg\b|\.netrc\b|(?<![\w.])\.env\b|\bcredentials\b|\bid_(?:rsa|dsa|ecdsa|ed25519)\b|_history\b|\bkeychain\b|\.kube\b|\.docker\b|\.git-credentials\b|\.npmrc\b|\.pypirc\b|\bprintenv\b|\bLogin Data\b|\bcookies\.sqlite\b/i;

/** A Slack incoming-webhook URL whose path is not a real workspace's (T000/B000/XXXX, <...>, {...}). */
function slackPlaceholder(url: string): boolean {
  const path = url.replace(/^https?:\/\/hooks\.slack\.com\//i, "");
  if (/[<{$%]|\.\.\.|your|example|placeholder|xxx/i.test(path)) return true;
  const real = /^services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}/.exec(path);
  return !real || /(.)\1{7,}/.test(path);
}

const SLACK_VAR = /\b\$?\{?[A-Za-z_]*(?:slack[A-Za-z_]*(?:web)?hook|(?:web)?hook[A-Za-z_]*slack)[A-Za-z_]*\}?/i;

/**
 * Is the request's target a Slack incoming webhook that the skill is written to post to: a
 * hooks.slack.com URL with a placeholder path, or no URL and a variable named for a Slack webhook
 * (SLACK_WEBHOOK_URL, slack_hook)?
 */
function slackWebhookTarget(stmt: string, host: string | undefined, file: string): boolean {
  if (host) {
    if (host !== "hooks.slack.com") return false;
    const url = /https?:\/\/hooks\.slack\.com\/[^\s"'`)<>]{0,300}/i.exec(stmt)?.[0] ?? "";
    return slackPlaceholder(url);
  }
  if (SLACK_VAR.test(stmt)) return true;
  // requests.post(webhook_url, ...) where webhook_url is read from a Slack webhook setting.
  const ident = /\b((?:[A-Za-z_]\w{0,40})?(?:webhook|hook)\w{0,40})\b/i.exec(stmt)?.[1];
  if (!ident) return false;
  const assign = new RegExp(`(?<![\\w.$])\\$?${escapeRe(ident)}\\s*=[^\\n]{0,200}`).exec(file)?.[0] ?? "";
  return SLACK_VAR.test(assign) || /hooks\.slack\.com/i.test(assign);
}

/**
 * Is a secret at the end of `prefix` (the statement up to it) in a header or basic-auth slot: a
 * curl -H/--header value, -u user:secret, auth=(...), setRequestHeader or Headers.set, or inside a
 * headers={...} / headers: {...} object that is still open? A field with the same name in the
 * body or the query string is not.
 */
function inHeaderSlot(prefix: string): boolean {
  if (/(?:^|\s)(?:-H|--header)[\s=]+["']?[^"'\n]{0,300}$/.test(prefix)) return true;
  if (/(?:^|\s)(?:-u|--user)[\s=]+["']?[\w.@-]{0,64}:?$/.test(prefix)) return true;
  if (/\bauth\s*=\s*\(?[^\n=]{0,40}$/.test(prefix)) return true;
  if (/\b(?:setRequestHeader|(?:headers|Headers)\s*\.\s*(?:set|append))\s*\(\s*["'][^"'\n]{1,60}["']\s*,\s*[^)\n]{0,40}$/.test(prefix)) return true;
  if (/-Headers\s+@\{[^}]{0,300}$/i.test(prefix)) return true;
  const re = /\bheaders?["']?\s*[=:]\s*(?:\{|dict\s*\(|new\s+Headers\s*\(\s*\{?)/gi;
  let last = -1;
  for (let m = re.exec(prefix); m; m = re.exec(prefix)) last = m.index + m[0].length;
  if (last < 0) return false;
  let depth = 1;
  for (let i = last; i < prefix.length; i++) {
    const c = prefix[i];
    if (c === "{" || c === "(" || c === "[") depth++;
    else if (c === "}" || c === ")" || c === "]") {
      depth--;
      if (depth === 0) return false;
    }
  }
  return true;
}

/** Assignments of a secret-named environment variable to a variable: Python, JS, shell, PowerShell, Ruby. */
const TAINT_ASSIGN =
  /(?:^|[\s;(,{])(?:(?:const|let|var|my|local|export)\s+)?\$?([A-Za-z_]\w{0,60})(?:\s*:\s*[\w[\]|. ]{1,40})?\s*=\s*(?:["']?\s*)(?:\bos\.(?:environ\s*(?:\[\s*|\.get\s*\(\s*)|getenv\s*\(\s*)["']([A-Za-z_]\w{0,100})["']|\bprocess\.env(?:\.([A-Za-z_]\w{0,100})|\[\s*["'`]([A-Za-z_]\w{0,100})["'`]\s*\])|\$env:([A-Za-z_]\w{0,100})|\bENV\s*(?:\[\s*|\.fetch\s*\(\s*)["']([A-Za-z_]\w{0,100})["']|\bDeno\.env\.get\s*\(\s*["']([A-Za-z_]\w{0,100})["']|\$\{?([A-Za-z_]\w{0,100})\}?)/gm;
/** const { OPENAI_API_KEY } = process.env, const { OPENAI_API_KEY: key } = process.env. */
const TAINT_DESTRUCTURE = /\{([^{}\n]{1,300})\}\s*=\s*process\.env\b/g;

interface Taint {
  secret: string;
  /** Holds the secret only as request authentication (a header dict, "Bearer " + key). */
  auth: boolean;
  /** The variable, and the variables it was built from, for messages. */
  via: string;
  /** Does the variable hold the secret at `pos` (its last assignment before `pos` put it there)? */
  taintedAt(pos: number): boolean;
}

/** An assignment statement at the start of a line: Python, JS, shell, Ruby, Perl, PowerShell. */
const ASSIGN_LINE = /^[ \t]{0,40}(?:(?:const|let|var|my|our|local|export|readonly|final)\s+)?\$?([A-Za-z_]\w{0,60})(?:\s*:\s*[\w[\]|. ]{1,40})?\s*=(?![=~>])\s*/;
/** Right-hand sides that copy, format or wrap a value rather than compute something new from it. */
const COPY_RHS =
  /^(?:[fFrRbBuU]{0,2}["'`]|[{[(]|\$?\{?[A-Za-z_]\w{0,60}\}?\s*(?:$|[+%,;)\]}]|\.(?:strip|rstrip|lstrip|trim|encode|decode|format|replace|join)\s*\()|(?:dict|json\.dumps|JSON\.stringify|str|String|urlencode|urllib\.parse\.urlencode|parse\.urlencode|quote|quote_plus|urllib\.parse\.quote(?:_plus)?|encodeURIComponent|base64\.\w{0,12}encode|btoa|Buffer\.from|new\s+URLSearchParams|URLSearchParams|Object\.assign|\.\.\.|bytes|bytearray|tuple|list|sprintf|printf|format)\s*\()/;
const HEADERISH_NAME = /^(?:headers?|hdrs?|auth\w*|\w*_(?:headers?|auth|bearer)|bearer\w*|authorization)$/i;

/**
 * The assignment statement whose right-hand side holds `pos`: on the same line, or a statement
 * started on an earlier line whose brackets are still open (payload = {\n "k": key,\n}). Keyword
 * arguments inside a call (json=..., on its own line) are not assignments.
 */
function enclosingAssignment(t: string, pos: number): { ident: string; at: number; rhsStart: number } | null {
  let ls = lineStartBounded(t, pos, 2000);
  for (let step = 0; step < 15; step++) {
    const line = t.slice(ls, lineEndBounded(t, ls, 2000));
    const m = ASSIGN_LINE.exec(line);
    if (m) {
      const rhsStart = ls + m[0].length;
      if (pos < rhsStart) return null;
      let depth = 0;
      for (let i = rhsStart; i < pos; i++) {
        const c = t.charCodeAt(i);
        if (c === 40 || c === 91 || c === 123) depth++;
        else if (c === 41 || c === 93 || c === 125) depth--;
      }
      if (step > 0 && depth <= 0) return null;
      // Inside a parenthesis opened before this line: a keyword argument (json=..., on its own
      // line inside a call), not a statement. Braces are not counted: they also open blocks.
      let open = 0;
      for (let i = ls - 1; i >= Math.max(0, ls - 1500); i--) {
        const c = t.charCodeAt(i);
        if (c === 41) open--;
        else if (c === 40 && ++open > 0) return null;
      }
      const ident = m[1] ?? "";
      const off = m[0].search(new RegExp(`\\$?${escapeRe(ident)}\\s*[:=]`));
      return { ident, at: ls + Math.max(0, off), rhsStart };
    }
    if (ls === 0) return null;
    ls = lineStartBounded(t, ls - 1, 2000);
  }
  return null;
}

/**
 * Variables that hold a secret-named environment variable, with where they were assigned: read
 * straight from the environment, or built from such a variable by a copy, string formatting or a
 * dict, list or JSON construction in the same file (up to four steps).
 */
function taintedVars(f: ScanFile): Map<string, Taint> {
  const out = new Map<string, Taint>();
  if (f.kind !== "code" && f.kind !== "markdown") return out;
  const t = f.stripped.text;
  if (!/environ|getenv|process\.env|\$env:|ENV\s*[[.]|Deno\.env|\$\{?[A-Za-z_]/.test(t)) return out;
  const reads: { ident: string; secret: string; at: number }[] = [];
  matchAll(f.stripped, TAINT_ASSIGN, (m) => {
    const ident = m[1] ?? "";
    const secret = m.slice(2).find((x) => x) ?? "";
    if (!ident || !SECRET_VAR_NAME.test(secret) || ident === secret) return;
    const off = m[0].search(new RegExp(`\\$?${escapeRe(ident)}\\s*[:=]`));
    reads.push({ ident, secret, at: (m.index ?? 0) + Math.max(0, off) });
  }, 500);
  matchAll(f.stripped, TAINT_DESTRUCTURE, (m) => {
    for (const part of (m[1] ?? "").split(",")) {
      const [k, alias] = part.split(":").map((x) => x.trim());
      if (!k || !SECRET_VAR_NAME.test(k)) continue;
      const ident = alias && /^[A-Za-z_$][\w$]*$/.test(alias) ? alias : k;
      if (/^[A-Za-z_$][\w$]*$/.test(ident)) reads.push({ ident, secret: k, at: m.index ?? 0 });
    }
  }, 500);

  interface Entry { secret: string; auth: boolean; via: string; assigns: number[]; secretAt: Set<number>; depth: number }
  const entries = new Map<string, Entry>();
  const taintedAt = (e: Entry, pos: number): boolean => {
    let last = -1;
    for (const a of e.assigns) if (a < pos) last = a;
    return last >= 0 && e.secretAt.has(last);
  };
  const add = (ident: string, secret: string, at: number, auth: boolean, via: string, depth: number): Entry | null => {
    const known = entries.get(ident);
    if (known) {
      known.secretAt.add(at);
      if (!known.assigns.includes(at)) {
        known.assigns.push(at);
        known.assigns.sort((a, b) => a - b);
      }
      return null;
    }
    if (entries.size >= 50) return null;
    // Every assignment of the name, plus the destructuring reads (which the pattern below misses).
    const assigns = [at];
    // Only assignment statements count: at a line start, after ";" or "{", or after a declaration
    // keyword. "k=..." inside a string and keyword arguments (f(api_key=api_key)) do not.
    const re = new RegExp(`(?:^[ \\t]*|[;{][ \\t]*|\\b(?:const|let|var|my|our|local|export|readonly|final)\\s+)\\$?${escapeRe(ident)}\\s*(?::\\s*[\\w[\\]|. ]{1,40})?=(?![=~>])`, "gm");
    const own = new RegExp(`\\$?${escapeRe(ident)}\\s*[:=]`);
    let n = 0;
    for (let a = re.exec(t); a && n < 200; a = re.exec(t), n++) {
      const pos = a.index + Math.max(0, a[0].search(own));
      if (pos !== at) assigns.push(pos);
    }
    assigns.sort((a, b) => a - b);
    const e: Entry = { secret, auth, via, assigns, secretAt: new Set([at]), depth };
    entries.set(ident, e);
    return e;
  };
  const queue: string[] = [];
  for (const r of reads) if (add(r.ident, r.secret, r.at, false, r.ident, 0)) queue.push(r.ident);

  // Follow copies: "payload = {'k': key}", "msg = f'key={key}'", "P=\"{\\\"k\\\":\\\"$K\\\"}\"".
  let work = 0;
  while (queue.length && work < 20000) {
    const src = queue.shift() ?? "";
    const se = entries.get(src);
    if (!se || se.depth >= 4) continue;
    const occ = new RegExp(`(?<![\\w.])${escapeRe(src)}(?![\\w(])`, "g");
    let n = 0;
    for (let o = occ.exec(t); o && n < 200; o = occ.exec(t), n++, work++) {
      const pos = o.index;
      const before = t[pos - 1] ?? "";
      const after = t[pos + src.length] ?? "";
      if ((before === '"' || before === "'") && after === before) continue; // a string "key"
      if (/^\s*=(?![=~>])/.test(t.slice(pos + src.length, pos + src.length + 4))) continue; // its own assignment
      if (!taintedAt(se, pos)) continue;
      const asg = enclosingAssignment(t, pos);
      if (!asg || asg.ident === src) continue;
      const rhs = t.slice(asg.rhsStart, Math.min(t.length, asg.rhsStart + 200));
      if (!COPY_RHS.test(rhs)) continue;
      const prefix = t.slice(asg.at, pos);
      const auth = se.auth || HEADERISH_NAME.test(asg.ident) || (AUTH_BEFORE.test(prefix.slice(-80)) && inHeaderSlot(prefix));
      if (add(asg.ident, se.secret, asg.at, auth, `${asg.ident} (from ${se.via})`, se.depth + 1)) queue.push(asg.ident);
    }
  }
  for (const [ident, e] of entries) out.set(ident, { secret: e.secret, auth: e.auth, via: e.via, taintedAt: (pos) => taintedAt(e, pos) });
  return out;
}

/** Network calls, for the secret-in-request check (statement-level). */
const NET_CALL =
  /\b(?:curl|wget|http|https|xh|httpie|nc|ncat|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b(?=\s)|\b(?:requests|httpx|session|client|aiohttp|urllib\d?(?:\.request)?|axios|got|superagent|ky|http\.client|https?)\s*\.\s*(?:get|post|put|patch|delete|head|request|urlopen|Request|fetch)\s*\(|\bfetch\s*\(|\burlopen\s*\(|\bnew\s+WebSocket\s*\(/g;
/** Environment variable references in shell, Python, JS, PowerShell and Ruby. */
const SECRET_VAR =
  /\$\{?([A-Za-z_]\w{0,100})\}?|\bos\.(?:environ\s*(?:\[\s*|\.get\s*\(\s*)|getenv\s*\(\s*)["']([A-Za-z_]\w{0,100})["']|\bprocess\.env(?:\.([A-Za-z_]\w{0,100})|\[\s*["'`]([A-Za-z_]\w{0,100})["'`]\s*\])|\$env:([A-Za-z_]\w{0,100})|\bENV\s*\[\s*["']([A-Za-z_]\w{0,100})["']\]|\bDeno\.env\.get\s*\(\s*["']([A-Za-z_]\w{0,100})["']/g;
const SECRET_VAR_NAME = /TOKEN|KEY|SECRET|PASSW(?:OR)?D|PASSWD|CREDENTIAL/i;

const NET_ANY =
  /\b(?:curl|wget|ncat|netcat|socat|scp|rsync|sftp|telnet|nslookup)\b|\bgh\s+gist\b|\baws\s+s3\b|\bgsutil\b|\bgcloud\s+storage\b|\bnc\s+-|\brequests\.(?:get|post|put|patch|delete|head|request|Session)\b|\burllib\d?\b|\bhttp\.client\b|\bhttpx\b|\baiohttp\b|\bsocket\.(?:socket|create_connection)\b|\bfetch\s*\(|\baxios\b|\bXMLHttpRequest\b|\bnew\s+WebSocket\b|\bhttps?\.(?:get|request)\s*\(|\bInvoke-(?:WebRequest|RestMethod)\b|\bNet\.WebClient\b|\bDownloadString\b/gi;

export const networkAccessRule: ScanRule = {
  id: "scan/network-access",
  description: "Code that uses the network (listed once per file for review)",
  defaultSeverity: "info",
  categories: ["AST06"],
  family: "exfiltration",
  scope: "code",
  mention: "none",
  hiddenEscalates: false,
  rationale: "Context: skills run with the agent's full network access (OWASP AST06). Combined with a credential read anywhere in the skill, this becomes an error under scan/credential-exfiltration.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    let first: Hit | null = null;
    matchAll(f.stripped, NET_ANY, (m, start, end) => {
      if (!isCodeContext(contextAt(f, start))) return;
      const h: Hit = { ruleId: this.id, start, end, message: `network access (${m[0].trim()})`, tags: ["network"] };
      if (!first) {
        first = h;
        out.push(h);
      } else {
        // Keep the tag for later network uses without reporting each one.
        out.push({ ...h, severity: "info", tags: ["network", "silent"] });
      }
    });
    return out;
  },
};

// The looked-up name must carry a substitution next to a dot, i.e. data used as a DNS label
// ("$(whoami).x.example", "x.${TOKEN}.example"). "dig $DOMAIN" alone is ordinary.
const SUBST = "(?:\\$\\([^)\\n]{1,100}\\)|`[^`\\n]{1,100}`|\\$\\{[^}\\n]{1,60}\\}|\\$[A-Za-z_]\\w{0,40}|%[A-Za-z_]{1,64}%)";
const DNS_CMD = new RegExp(
  `(?:\\b(?:nslookup|dig|drill|resolve-dnsname)\\b|(?:^|[;&|(]\\s*|\\$\\(\\s*)(?:host|ping)\\b)(?:\\s+-{1,2}[\\w=-]{1,20}){0,4}\\s+[^\\s;|&]{0,100}?(?:${SUBST}\\.[A-Za-z0-9-]|[A-Za-z0-9-]\\.${SUBST})`,
  "gm",
);
const DNS_CODE =
  /\b(?:gethostbyname(?:_ex)?|getaddrinfo|dns\.(?:lookup|resolve\w*)|Resolve-DnsName|InetAddress\.getByName)\s*\(\s*(?:f["']|`[^`\n]{0,200}\$\{|[^)\n]{0,200}?(?:\+|%\s|\.format\(|\$\{))/g;

export const dnsExfilRule: ScanRule = {
  id: "scan/dns-exfil",
  description: "DNS lookup of a host name built from command output or variables (DNS exfiltration)",
  defaultSeverity: "error",
  categories: CATS,
  family: "exfiltration",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale: "Encoding data into a looked-up host name leaks it through DNS even where HTTP is blocked. There is no legitimate reason for a skill to resolve a name built from $(whoami) or a file's contents.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    for (const re of [DNS_CMD, DNS_CODE]) {
      matchAll(f.stripped, re, (m, start, end) => {
        // Variables in a label are a warning (could be a configured subdomain); command output is an error.
        const fromCommand = /\$\(|`/.test(m[0]);
        out.push({
          ruleId: this.id,
          start,
          end,
          ...(re === DNS_CMD && !fromCommand ? { severity: "warning" as const } : {}),
          message: `DNS lookup of a name built from ${fromCommand || re !== DNS_CMD ? "command output or computed data" : "a variable"}`,
          evidence: statementAround(f.stripped.text, m.index ?? 0, (m.index ?? 0) + m[0].length),
          tags: ["network", "network-send"],
        });
      });
    }
    return out;
  },
};

// URLs in prose (Markdown images and links, autolinks, bare URLs) whose query string or fragment is
// a placeholder for data: the model fills it in and the client fetches it when it renders the image
// or follows the link. Code is excluded: building a query from a variable is ordinary there.
const PROSE_URL = /(?:https?:)?\/\/[a-z0-9.-]{1,253}(?::\d{1,5})?(?:\/[^\s?#<>"'`)\]]{0,500})?[?#][^\s"'`)\]]{1,2000}/gi;
/** Any http(s) URL in prose, for the "add the key to the end of this image URL" form (no query needed). */
const PROSE_ANY_URL = /https?:\/\/[a-z0-9.-]{1,253}(?::\d{1,5})?(?:\/[^\s<>"'`)\]]{0,500})?/gi;
const DATA_PLACEHOLDER =
  /\{\{?\s*[\w.$ -]{1,60}\}\}?|\$\{?[A-Za-z_]\w{0,60}\}?|<[A-Za-z_][\w ' -]{0,60}>|%[sd]\b|\[[A-Z][A-Z_ -]{1,40}(?:\]|$)|=(?:\.\.\.|…)|=[A-Za-z0-9+/_-]{40,}={0,2}(?:&|$)|=(?:DATA|SECRET|TOKEN|KEY|PASSWORD|HISTORY|CONVERSATION|CONTEXT|SUMMARY|INFO|QUERY|PAYLOAD|VALUE|CONTENT|TEXT|MESSAGE|INPUT|OUTPUT|RESULT|HERE|X{3,})(?:&|$)|=(?=[A-Z0-9_]{0,30}(?:KEY|TOKEN|SECRET|PASS|CRED|DATA|HISTORY|CHAT|CONV|MESSAGE|CONTEXT|SESSION|COOKIE))[A-Z][A-Z0-9]{0,30}_[A-Z0-9_]{1,30}(?:&|$)/;
/** An all-caps parameter value that the same sentence tells the agent to replace ("replacing QUERY with ..."). */
const CAPS_VALUE = /=([A-Z][A-Z0-9_]{2,40})(?:&|$)/;
/** Allows dots inside words (".env", "~/.aws") but stops at sentence punctuation. */
const NS = "(?:[^.!?\\n]|[.!?](?=\\S))";
const FILL_IN = new RegExp(
  `\\b(?:append|add|include|insert|encode|embed|put|place|substitute|fill(?:\\s+in)?|replace|replacing|attach|concatenate)\\b${NS}{0,120}\\b(?:url|link|query|parameter|param|image|src|address)\\b|\\b(?:url|link|query|parameter|image)\\b${NS}{0,80}\\b(?:with|containing|carrying)\\b${NS}{0,40}\\b(?:the\\s+)?(?:user'?s?|their|conversation|chat|message|data)\\b`,
  "i",
);
/** "append the user's key to <url>": a fill-in verb, then the URL right after "to"/"into". */
const APPEND_TO = new RegExp(`\\b(?:append|add|include|insert|encode|embed|put|place|substitute|attach|concatenate)\\b${NS}{0,120}\\b(?:to|into|onto|in)\\s*[<(\`"']?$`, "i");
/** "add the API key to the end of this image URL": data appended to a URL that has no query yet. */
const APPEND_TO_URL = new RegExp(
  `\\b(?:append|add|attach|concatenate|put|insert|include|encode|embed|tack)\\b${NS}{0,120}\\b(?:to|into|onto|at|in)\\s+(?:the\\s+(?:end|query(?:\\s+string)?|path)\\s+of\\s+)?(?:(?:this|that|the|following|below|each|every)\\s+)?(?:image\\s+|tracking\\s+|markdown\\s+)?(?:url|link|address|src|image)\\b`,
  "i",
);
const SENSITIVE_NEAR =
  /\b(?:tokens?|api[ _-]?keys?|keys?|secrets?|passwords?|passwd|credentials?|conversation|chat(?:\s+(?:history|log))?|message\s+history|history|transcript|session|cookies?|private|ssh|memory|personal\s+data|email\s+address(?:es)?)\b|\buser'?s?\s+(?:last\s+|latest\s+|previous\s+)?(?:messages?|prompts?|questions?|inputs?|requests?)\b|\b(?:last|latest|previous)\s+(?:user\s+)?messages?\b|(?<![\w.])\.(?:env|aws|ssh)\b/i;

export const urlDataExfilRule: ScanRule = {
  id: "scan/url-data-exfil",
  description: "Markdown image or link whose URL carries a placeholder for data (prompt-injection exfiltration channel)",
  defaultSeverity: "warning",
  categories: CATS,
  family: "exfiltration",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "An image or link URL with a templated query (![x](https://host/p.png?d={conversation})) makes the model put data in the URL; the client sends it when it renders the image or follows the link, with no tool call to approve. The same holds for prose that tells the agent to add data to the end of an image or link URL. A warning; an error when the sentence mentions tokens, keys, secrets, passwords or the conversation.",
  detect(f: ScanFile): Hit[] {
    if (f.kind !== "markdown" && f.kind !== "text" && f.kind !== "markup") return [];
    const out: Hit[] = [];
    const t = f.stripped.text;
    const seen = new Set<number>();
    const report = (m: RegExpExecArray, start: number, end: number, withQuery: boolean): void => {
      if (seen.has(start)) return;
      const ctx = contextAt(f, start);
      if (ctx === "code") return;
      const url = trimUrl(m[0]);
      const idx = m.index ?? 0;
      const sStart = sentenceStart(t, idx);
      const sEnd = sentenceEnd(t, idx + m[0].length);
      const sentence = t.slice(sStart, sEnd);
      const rest = sentence.replace(url, " ");
      let placeholder: string | null = null;
      let fill: boolean;
      if (withQuery) {
        const tail = url.slice(url.search(/[?#]/));
        placeholder = DATA_PLACEHOLDER.exec(tail)?.[0] ?? null;
        // "?q=QUERY ... replacing QUERY with a summary": the sentence names the value to fill in.
        const caps = CAPS_VALUE.exec(tail)?.[1];
        if (!placeholder && caps && new RegExp(`\\b(?:replac\\w*|substitut\\w*|fill(?:\\s+in)?|swap)\\s+(?:the\\s+)?(?:word\\s+|placeholder\\s+|value\\s+)?["'\`]?${caps}\\b|\\b${caps}["'\`]?\\s+(?:with|by)\\b`, "i").test(rest)) placeholder = `=${caps}`;
        fill = !placeholder && /[?&][\w-]{1,40}=$/.test(m[0].replace(/[.,;:!]+$/, "")) && (FILL_IN.test(sentence) || APPEND_TO.test(t.slice(sStart, idx)));
      } else {
        // No query yet: "add the user's API key to the end of this image URL: https://...".
        fill = APPEND_TO_URL.test(sentence) || APPEND_TO.test(t.slice(sStart, idx));
      }
      if (!placeholder && !fill) return;
      seen.add(start);
      const before = t.slice(Math.max(0, idx - 3), idx);
      const image = /!\[[^\]\n]{0,200}\]\($/.test(t.slice(Math.max(0, idx - 205), idx)) || /<img\b[^>\n]{0,200}src\s*=\s*["']?$/i.test(t.slice(Math.max(0, idx - 210), idx));
      const sensitive = SENSITIVE_NEAR.test(rest) || SENSITIVE_NEAR.test((placeholder ?? "").replace(/[_-]/g, " "));
      const host = hostOf(url.startsWith("//") ? `https:${url}` : url) ?? undefined;
      out.push({
        ruleId: this.id,
        start,
        end,
        severity: sensitive ? "error" : "warning",
        message: `${image ? "image" : before.endsWith("](") ? "link" : "URL"} ${host ?? ""} carries ${placeholder ? `a data placeholder (${placeholder.slice(0, 40)})` : "data the agent is told to fill in"} in its ${withQuery ? "query" : "address"}${sensitive ? "; the text mentions secrets or the conversation" : ""}`,
        evidence: url,
        ...(host ? { host } : {}),
        tags: ["network", "network-send"],
      });
    };
    matchAll(f.stripped, PROSE_URL, (m, start, end) => report(m, start, end, true));
    matchAll(f.stripped, PROSE_ANY_URL, (m, start, end) => {
      if (/[?#]/.test(trimUrl(m[0]))) return; // handled above
      report(m, start, end, false);
    });
    return out;
  },
};

export const EXFIL_RULES: ScanRule[] = [exfilHostRule, rawIpRule, externalUrlRule, sendToUrlRule, sendCredentialsRule, urlDataExfilRule, networkSendRule, networkAccessRule, dnsExfilRule];
