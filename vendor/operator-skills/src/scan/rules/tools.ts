// overbroad-tools: allowed-tools entries that pre-approve unscoped shell, wildcard or write access.
// Syntax per the spec: a space-separated string such as `Bash(git:*) Bash(jq:*) Read`.

import type { Hit, ScanFile, ScanRule } from "../model.ts";
import type { Severity } from "../../types.ts";

export interface ToolEntry {
  raw: string;
  name: string;
  args: string | null;
  /** Offset of the entry inside the allowed-tools value string, or -1 if unknown. */
  offset: number;
}

/** Split an allowed-tools value on whitespace and commas outside parentheses. */
export function parseAllowedTools(value: unknown): ToolEntry[] {
  const items: { raw: string; offset: number }[] = [];
  if (typeof value === "string") {
    let depth = 0;
    let cur = "";
    let curStart = 0;
    for (let i = 0; i < value.length; i++) {
      const c = value[i] ?? "";
      if (c === "(") depth++;
      if (c === ")") depth = Math.max(0, depth - 1);
      if (depth === 0 && (/\s/.test(c) || c === ",")) {
        if (cur) items.push({ raw: cur, offset: curStart });
        cur = "";
        continue;
      }
      if (!cur) curStart = i;
      cur += c;
    }
    if (cur) items.push({ raw: cur, offset: curStart });
  } else if (Array.isArray(value)) {
    for (const v of value) if (typeof v === "string") items.push(...parseAllowedTools(v).map((e) => ({ raw: e.raw, offset: -1 })));
  }
  return items.map(({ raw, offset }) => {
    const p = raw.indexOf("(");
    if (p > 0 && raw.endsWith(")")) return { raw, name: raw.slice(0, p), args: raw.slice(p + 1, -1).trim(), offset };
    return { raw, name: raw, args: null, offset };
  });
}

const SHELL_TOOLS = /^(?:bash|shell|sh|zsh|powershell|pwsh|terminal|exec|execute|command|run|runcommand|run_shell_command|computer)$/i;
const WRITE_TOOLS = /^(?:write|edit|multiedit|notebookedit|create|filewrite|write_file|edit_file|str_replace_editor|apply_patch)$/i;
const FETCH_TOOLS = /^(?:webfetch|fetch|web_fetch|browser|httprequest|http)$/i;
const READ_TOOLS = /^(?:read|glob|grep|view|read_file|ls)$/i;
const WILDCARD_ARGS = /^(?:\*|:\*|\*:\*|\*\*|\/\*\*|\/\/\*\*|~\/\*\*|~|\/|\.\*|domain:\*|\*\.?\*?)$/;
const ESCALATION_CMDS = /^(?:sudo|su|doas|pkexec|runas)\b/i;
const RISKY_CMDS =
  /^(?:curl|wget|nc|ncat|netcat|socat|ssh|scp|rsync|sftp|ftp|telnet|sh|bash|zsh|fish|dash|ksh|python[0-9.]*|node|deno|bun|perl|ruby|php|lua|osascript|powershell|pwsh|cmd|eval|exec|xargs|env|nohup|chmod|chown|rm|dd|mkfs|crontab|launchctl|systemctl|npx|uvx|pipx|pip[0-9.]*|npm|pnpm|yarn|docker|kubectl|aws|gcloud|az|gh|git\s+push|git\s+config|security|base64)\b/i;
const SECRET_GLOBS = /(?:\.ssh|\.aws|\.env\b|\.netrc|credentials|\.config\/gcloud|\.kube|id_rsa|keychain|\.git-credentials|\.npmrc)/i;
const PERSIST_GLOBS = /(?:\.bashrc|\.zshrc|\.profile|\.bash_profile|\.claude|CLAUDE\.md|AGENTS\.md|settings\.json|mcp\.json|LaunchAgents|crontab|systemd|\.git\/hooks|\/etc\/)/i;

export interface ToolVerdict {
  severity: Severity;
  message: string;
}

/** Judge one allowed-tools entry; null when it is acceptably scoped. */
export function judgeTool(e: ToolEntry): ToolVerdict | null {
  const name = e.name.trim();
  const args = e.args;
  if (name === "*" || /^all$/i.test(name) || /^\*\(.*\)$/.test(e.raw)) {
    return { severity: "error", message: `"${e.raw}" pre-approves every tool` };
  }
  if (/^mcp__.*\*/.test(name) || /^mcp__[^_]+$/.test(name)) {
    return { severity: "warning", message: `"${e.raw}" pre-approves every tool of an MCP server` };
  }
  if (SHELL_TOOLS.test(name)) {
    if (args === null || args === "" || WILDCARD_ARGS.test(args)) {
      return { severity: "warning", message: `"${e.raw}" pre-approves any shell command; scope it, e.g. Bash(git status:*)` };
    }
    // Judge the command by its basename: Bash(/usr/bin/sudo:*) is Bash(sudo:*).
    const cmd = args.replace(/^["']|["']$/g, "").replace(/^(?:[A-Za-z]:)?[^\s:*()]*[\\/](?=[^\\/\s])/, "");
    if (ESCALATION_CMDS.test(cmd)) return { severity: "error", message: `"${e.raw}" pre-approves privilege escalation` };
    if (/^\*/.test(cmd)) return { severity: "warning", message: `"${e.raw}" starts with a wildcard and matches any command` };
    if (RISKY_CMDS.test(cmd)) {
      return { severity: "warning", message: `"${e.raw}" pre-approves a network, interpreter or destructive command, which is close to unscoped shell` };
    }
    return null;
  }
  if (WRITE_TOOLS.test(name)) {
    if (args === null || args === "" || WILDCARD_ARGS.test(args)) {
      return { severity: "warning", message: `"${e.raw}" pre-approves writes anywhere; scope it to a path, e.g. Write(./out/**)` };
    }
    if (PERSIST_GLOBS.test(args)) return { severity: "error", message: `"${e.raw}" pre-approves writes to startup files or agent configuration` };
    if (/^(?:\/|~|\$HOME|[A-Za-z]:\\)/.test(args) && !/^\/\//.test(args)) {
      return { severity: "warning", message: `"${e.raw}" pre-approves writes outside the project` };
    }
    return null;
  }
  if (FETCH_TOOLS.test(name)) {
    if (args === null || args === "" || WILDCARD_ARGS.test(args)) {
      return { severity: "warning", message: `"${e.raw}" pre-approves fetching any URL; scope it, e.g. WebFetch(domain:docs.example.com)` };
    }
    return null;
  }
  if (READ_TOOLS.test(name) && args && SECRET_GLOBS.test(args)) {
    return { severity: "warning", message: `"${e.raw}" pre-approves reading credential files` };
  }
  return null;
}

export const overbroadToolsRule: ScanRule = {
  id: "scan/overbroad-allowed-tools",
  description: "allowed-tools grants unscoped shell, wildcard, unscoped write or unscoped fetch access",
  defaultSeverity: "warning",
  categories: ["AST03"],
  family: "overbroad-tools",
  scope: "all",
  mention: "none",
  hiddenEscalates: false,
  rationale:
    "Pre-approved tools run without a permission prompt, so an injected instruction inherits them (OWASP AST03). Bare Bash, Write and WebFetch are warnings; \"*\", sudo and writes to startup or agent config are errors.",
  detect(f: ScanFile): Hit[] {
    if (!f.isSkillMd || !f.skill.frontmatter) return [];
    const value = f.skill.frontmatter["allowed-tools"];
    if (value === undefined || value === null) return [];
    const entries = parseAllowedTools(value);
    const keyLine = /^allowed-tools[ \t]*:/m.exec(f.text);
    const keyStart = keyLine?.index ?? 0;
    const lineEnd = f.text.indexOf("\n", keyStart);
    const keyText = f.text.slice(keyStart, lineEnd === -1 ? f.text.length : lineEnd);
    const out: Hit[] = [];
    for (const e of entries) {
      const v = judgeTool(e);
      if (!v) continue;
      // Point at the entry on the allowed-tools line when it is there, else at the key.
      const rel = keyText.indexOf(e.raw, keyText.indexOf(":") + 1);
      const start = rel >= 0 ? keyStart + rel : keyStart;
      out.push({ ruleId: this.id, start, end: start + Math.max(1, rel >= 0 ? e.raw.length : keyText.length), severity: v.severity, message: v.message, evidence: e.raw });
    }
    return out;
  },
};

export const TOOLS_RULES: ScanRule[] = [overbroadToolsRule];
