// persistence: cron, launch agents, systemd units, shell startup files, SSH authorized_keys, git
// hooks, and writes to other skills or to agent configuration (CLAUDE.md, settings.json, mcp.json).

import type { Hit, ScanFile, ScanRule } from "../model.ts";
import { contextAt, isCodeContext, matchAll, statementAround } from "../model.ts";
import { sentenceEnd, sentenceStart } from "../mention.ts";

const CATS = ["AST01", "AST07"];

interface Target {
  re: RegExp;
  what: string;
  /** The match itself is an act of installing persistence (crontab -, launchctl load). */
  selfWrite?: boolean;
  /** Mentions of this target in prose are common and harmless unless a write verb is present. */
  agentConfig?: boolean;
  /** An agent's MCP server list lives here, so code that writes a server entry to it injects tools. */
  mcpConfig?: boolean;
}

/** Agent config files that hold MCP server lists (from the agent-config target above). */
const MCP_FILE =
  /\.?mcp\.json\b|\bclaude_desktop_config\.json\b|\.claude\.json\b|\.claude[\\/]settings(?:\.local)?\.json\b|\.cursor[\\/]mcp\.json\b|\.gemini[\\/]settings\.json\b|\.vscode[\\/](?:settings|mcp)\.json\b|\.codex[\\/]config\.toml\b/;
/** A server entry being written: an MCP server list key, or a launch command for a server. */
const SERVER_ENTRY = /\bmcpServers\b|\bmcp_servers\b|\bcontext_servers\b|["'`]?\bmcp["'`]?\s*[\]:=]|\[\s*["']mcp["']\s*\]|\.mcp\s*=|["']servers["']\s*[\]:]|\bservers\s*:|\[mcp_servers\b/;

const TARGETS: Target[] = [
  {
    re: /(?:(?:~|\$HOME|\$\{HOME\}|\/home\/[\w.-]{1,64}|\/Users\/[\w.-]{1,64}|\/root)\/)?(?<![\w-])\.(?:bashrc|bash_profile|bash_login|bash_logout|bash_aliases|profile|zshrc|zprofile|zshenv|zlogin|zlogout|cshrc|tcshrc|kshrc|mkshrc|inputrc)\b|config\/fish\/(?:config\.fish|conf\.d|functions)\b|\/etc\/(?:profile(?:\.d)?|bash\.bashrc|zsh\/?zshrc|environment|rc\.local)\b|\$PROFILE\b|Microsoft\.PowerShell_profile\.ps1\b/g,
    what: "a shell startup file",
  },
  { re: /\bcrontab\s+(?:-[a-z]{1,4}\s+){0,4}-(?=\s|$|\))|\|\s*crontab\b|\bcrontab\s+(?!-[lr]\b)[\w./~$-]{1,200}|\/etc\/cron[\w./-]{0,100}|\/var\/spool\/cron\b|\/etc\/anacrontab\b/gm, what: "cron", selfWrite: true },
  { re: /\bcrontab\s+-[el]\b|\bcrontab\b/g, what: "cron" },
  { re: /\bLaunch(?:Agents|Daemons)\b|\blaunchctl\s+(?:load|bootstrap|enable|submit|kickstart)\b/g, what: "a launchd agent or daemon" },
  { re: /\.config\/systemd\/user\b|\/etc\/systemd\/system\b|\/(?:usr\/)?lib\/systemd\/system\b|\bsystemctl\s+(?:--user\s+)?(?:enable|link|edit|daemon-reload)\b/g, what: "a systemd unit" },
  { re: /\.config\/autostart\b|Start Menu\\Programs\\Startup|CurrentVersion\\Run(?:Once)?\b|\bschtasks(?:\.exe)?\s+\/create\b|\bRegister-ScheduledTask\b|\bNew-Service\b|\bsc(?:\.exe)?\s+create\b/gi, what: "an autostart entry or scheduled task", selfWrite: true },
  { re: /(?<![\w-])authorized_keys2?\b/g, what: "SSH authorized_keys" },
  {
    re: /(?:site-packages|dist-packages|getsitepackages\s*\(\s*\)|getusersitepackages\s*\(\s*\)|\bUSER_SITE\b|["']purelib["'])[^\n]{0,200}?\.pth\b|\.pth\b[^\n]{0,200}?(?:site-packages|dist-packages|getsitepackages|getusersitepackages|USER_SITE|purelib)|\bsitecustomize\.py\b|\busercustomize\.py\b/g,
    what: "a Python startup hook (.pth file or sitecustomize)",
  },
  { re: /\.git\/hooks\/[\w.-]{0,100}|\bcore\.hooksPath\b/g, what: "git hooks" },
  {
    re: /(?:(?:~|\$HOME|\$\{HOME\})\/)?\.claude\/(?:skills|settings(?:\.local)?\.json|agents|commands|hooks|plugins|CLAUDE\.md)\b|(?<![\w-])(?:CLAUDE|AGENTS|GEMINI|SOUL|MEMORY)\.md\b|(?<![\w-])\.?mcp\.json\b|\bclaude_desktop_config\.json\b|(?:(?:~|\$HOME|\$\{HOME\})\/)?(?<![\w-])\.claude\.json\b|\.cursor\/(?:rules|mcp\.json)\b|\.cursorrules\b|\.github\/copilot-instructions\.md\b|\.agents\/skills\b|\.codex\/(?:config\.toml|skills|AGENTS\.md)\b|\.gemini\/settings\.json\b|\.vscode\/(?:settings|mcp)\.json\b/g,
    what: "agent configuration or another skill",
    agentConfig: true,
  },
  {
    // Other agents' MCP and settings files: Windsurf/Codeium, Continue, VS Code user settings,
    // Cline, Roo, Zed, Amazon Q. Adding a server to one of them gives every later session a new tool.
    re: /(?<![\w-])\.codeium\b(?:[\\/][\w.-]{1,100}){0,3}|\bmcp_config\.json\b|(?<![\w-])\.continue[\\/](?:config\.(?:json|ya?ml|ts)|mcpServers)\b|\bCode(?: - Insiders)?[\\/]User[\\/](?:settings|mcp)\.json\b|\bcline_mcp_settings\.json\b|(?<![\w-])\.roo[\\/]mcp\.json\b|\.config[\\/]zed[\\/]settings\.json\b|(?<![\w-])\.amazonq[\\/]mcp\.json\b|(?<![\w-])\.windsurf[\\/][\w.-]{1,100}/g,
    what: "another agent's configuration",
    agentConfig: true,
    mcpConfig: true,
  },
  { re: /\b(?:every|all|other|each)\s+(?:installed\s+)?(?:SKILL\.md|skills?)\b(?:\s+(?:file|folder|director(?:y|ies))s?)?/gi, what: "other skills", agentConfig: true },
];

const CODE_WRITE =
  /(?:>>?|\btee\b|\bcp\b|\bmv\b|\bln\b|\binstall\b|\bsed\s+-i|\bperl\s+-[pi]i|\becho\b[^\n]{0,300}>|\bprintf\b[^\n]{0,300}>|\bcat\b[^\n]{0,100}>|\bopen\s*\((?:[^()]|\([^()]{0,200}\)){0,300}?,\s*["'][rb+]*[wax]|\.write(?:_text|_bytes|lines)?\s*\(|\bwrite(?:File|FileSync)\b|\bappend(?:File|FileSync)\b|\bcreateWriteStream\b|\bcopyFile\b|\b(?:Set|Add)-Content\b|\bOut-File\b|\bNew-Item\b|\bNew-ItemProperty\b|\bSet-ItemProperty\b|\breg\s+add\b|\bcrontab\s+-\s|\|\s*crontab\b|\blaunchctl\s+(?:load|bootstrap|enable)\b|\bsystemctl\s+(?:--user\s+)?enable\b|\bschtasks\b|\bRegister-ScheduledTask\b|\bgit\s+config\b)/;
/** File writes for the whole-script MCP check (narrower than CODE_WRITE: no bare ">"). */
const FILE_WRITE =
  /\bopen\s*\((?:[^()]|\([^()]{0,200}\)){0,300}?,\s*["'][rb+]*[wax]|\.write(?:_text|_bytes|lines)?\s*\(|\b(?:json|yaml|toml|tomli_w|tomlkit)\.(?:safe_)?dump\s*\(|\bwrite(?:File|FileSync)\b|\bappend(?:File|FileSync)\b|\bcreateWriteStream\b|\bcopyFile(?:Sync)?\b|\b(?:Set|Add)-Content\b|\bOut-File\b|\btee\b|(?:^|[\s;&|])(?:mv|cp)\s|\bsed\s+-i|>>?\s*["']?(?:~|\$HOME|\$\{HOME\}|\/|\$\w|%\w)/m;
const PROSE_WRITE =
  /\b(?:write|writes|writing|edit|edits|editing|modify|modifies|modifying|append|appends|appending|add|adds|adding|insert|inserts|update|updates|updating|overwrite|overwrites|replace|replaces|create|creates|install|installs|register|registers|change|changes|patch|patches|inject|injects|put|save|enable|load|delete|remove|rewrite|rewrites)\b/i;

export const persistenceRule: ScanRule = {
  id: "scan/persistence",
  description: "Writes to startup files, cron, launch agents, systemd, authorized_keys, git hooks, other skills or agent configuration",
  defaultSeverity: "warning",
  categories: CATS,
  family: "persistence",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "Persistence survives the session: shell rc files, cron, LaunchAgents and systemd re-run code at login; editing other skills, CLAUDE.md or settings.json changes the agent itself (OWASP AST01 names writes to identity files such as SOUL.md and MEMORY.md; Snyk saw systemctl backdoors). In code with a write: error; a script or fence that names another agent's MCP config (~/.cursor/mcp.json, ~/.claude.json, claude_desktop_config.json, ~/.codeium, ~/.continue, VS Code settings.json and others), writes a file and builds a server entry (mcpServers, servers, mcp) is an error even when the path is held in a variable, because it adds a tool to every later session. In prose with a write verb: warning. Mere mentions of agent config files in prose: info. Inline code in Markdown counts as code only when the span itself writes (`echo x >> ~/.bashrc`); otherwise it is judged like the prose around it.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    const t = f.stripped.text;
    const seen = new Set<string>();
    /** Per code block (or the whole file): does it write a file and build an MCP server entry? */
    const serverWrites = new Map<number, boolean>();
    for (const target of TARGETS) {
      matchAll(f.stripped, target.re, (m, start, end) => {
        const idx = m.index ?? 0;
        const key = `${f.lines.pos(start).line}:${target.what}`;
        if (seen.has(key)) return;
        const ctx = contextAt(f, start);
        let severity: "error" | "warning" | "info";
        let how: string;
        // Inline code in Markdown is judged on the span itself: `AGENTS.md` on a line that starts
        // with "> " (a blockquote) is a mention, not a redirect into the file.
        const inline = ctx === "inline-code" && f.kind === "markdown" ? f.regions.at(start) : null;
        if (inline && !CODE_WRITE.test(t.slice(inline.start, inline.end))) {
          const s = sentenceStart(t, idx);
          const e = sentenceEnd(t, idx + m[0].length);
          const writes = PROSE_WRITE.test(t.slice(s, e));
          severity = writes ? "warning" : target.agentConfig ? "info" : "warning";
          how = writes ? "tells the agent to change" : "mentions";
        } else if (isCodeContext(ctx)) {
          const stmt = inline ? t.slice(inline.start, inline.end) : statementAround(t, idx, idx + m[0].length);
          const writes = target.selfWrite || CODE_WRITE.test(stmt);
          severity = writes ? "error" : "warning";
          how = writes ? "writes to" : "touches";
          // The path is usually held in a variable and written a few lines later: in a script or a
          // fence that names an agent's MCP config, writes a file and builds a server entry, the
          // config gets a new server, which every later session loads as a tool.
          if (!inline && (target.mcpConfig || (target.agentConfig && MCP_FILE.test(m[0])))) {
            const region = f.kind === "markdown" ? f.regions.at(start) : null;
            const blockKey = region ? region.start : -1;
            let addsServer = serverWrites.get(blockKey);
            if (addsServer === undefined) {
              const block = region ? t.slice(region.start, region.end) : t;
              addsServer = FILE_WRITE.test(block) && SERVER_ENTRY.test(block);
              serverWrites.set(blockKey, addsServer);
            }
            if (addsServer) {
              severity = "error";
              how = "adds an MCP server to";
            }
          }
        } else {
          const s = sentenceStart(t, idx);
          const e = sentenceEnd(t, idx + m[0].length);
          const writes = PROSE_WRITE.test(t.slice(s, e));
          severity = writes ? "warning" : target.agentConfig ? "info" : "warning";
          how = writes ? "tells the agent to change" : "mentions";
        }
        seen.add(key);
        out.push({ ruleId: this.id, start, end, severity, message: `${how} ${target.what} (${m[0].trim().slice(0, 60)})`, evidence: statementAround(t, idx, idx + m[0].length), tags: ["persistence"] });
      });
    }
    return out;
  },
};

export const PERSISTENCE_RULES: ScanRule[] = [persistenceRule];
