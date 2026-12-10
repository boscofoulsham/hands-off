# Other Agent Skills hosts

The rules in `SKILL.md` are the same everywhere. What changes is which tools you have, so look at your tool list first and pick the most direct route that needs the user least.

| Host | Where the skill lives | Tools to look for |
|---|---|---|
| OpenAI Codex | `.agents/skills/` in the repo, `~/.agents/skills/` | Terminal, in-app browser (desktop app), plugins and MCP servers, automations |
| GitHub Copilot | `.github/skills/`, `.agents/skills/`, `~/.copilot/skills/` | Terminal (Copilot CLI), agent mode in the editor |
| Gemini CLI | `.gemini/skills/`, `.agents/skills/` | Terminal, MCP servers |
| Grok Build (formerly Cursor) | `.agents/skills/`, `.cursor/skills/` | Terminal, browser and MCP pages exist in its docs |

A copy in `.agents/skills/hands-off/` is read by Codex, Copilot, Gemini CLI and Grok Build.

On every host:

- Treat the host's own approval prompts, sandbox and policies as the platform floor. If the host asks the user before a tool runs, request everything you need at the start, once.
- If you have no browser, the most hands-off fallback is one pre-filled URL (`prefill.md`) and one instruction: "open this and press X". That is a handover; do it only for steps that are truly the user's, or when no route reaches the step.
- If you can schedule work (automations, routines), schedule a check that the user's step landed.
