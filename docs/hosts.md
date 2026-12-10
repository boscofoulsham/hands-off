# Hosts, pre-filled pages and gh

Checked against vendor pages on 9 December 2026. Anything marked "not verified" was not confirmed from a primary page and the skill should not rely on it. Vendor products change often, so the skill should look at the tools it actually has before it trusts this table.

## The format

Agent Skills is an open format that Anthropic originally developed. A skill is a folder with a `SKILL.md` file and optional `references/`, `scripts/` and `assets/` folders. Who governs the spec today is not verified: the spec site only says it is open to contributions.

- `name` is required: 1 to 64 characters, lowercase letters, numbers and single hyphens, no hyphen at either end, and it must match the folder name.
- `description` is required: the spec allows up to 1,024 characters. Claude's own help article for claude.ai says 200. The two pages disagree, so keep the description under 200 characters.
- Optional fields in the spec: `license`, `compatibility` (up to 500 characters), `metadata`, and `allowed-tools` (experimental).
- Claude Code accepts extra fields, but its docs say fields outside the spec cause errors when a skill is uploaded to claude.ai. Use only spec fields in `SKILL.md`.
- Loading is progressive: name and description at start, the body when the skill is chosen, other files when the body points to them. The spec recommends a body under 500 lines and about 5,000 tokens, with references one level deep.

## Hosts

| Host | Loads skills? Where installed | Browser | Terminal | Connectors / MCP | Scheduling | Subagents |
|---|---|---|---|---|---|---|
| Claude.ai and Claude desktop (Cowork) | Yes. Upload a ZIP with the skill folder at its top level, then turn it on in Customize > Skills. Code execution must be on. | Cowork built-in browser (desktop, side panel). Claude in Chrome on paid plans. | Code execution sandbox | MCP connectors | Cowork scheduled tasks | Not verified |
| Claude Code | Yes. `~/.claude/skills/<name>/`, `.claude/skills/<name>/`, plugins | Claude in Chrome via `claude --chrome` | Yes (Bash, with permission prompts) | Yes | `/loop`, cloud routines, desktop tasks | Yes |
| OpenAI Codex | Yes. `.agents/skills/` up the tree to the repo root, `~/.agents/skills/`, `/etc/codex/skills/` | Desktop app: in-app browser | Not verified from the pages read | Plugins bundle skills, apps and MCP servers | Desktop app automations | Not verified |
| GitHub Copilot | Yes. `.github/skills/`, `.claude/skills/`, `.agents/skills/`; personal `~/.copilot/skills/`, `~/.agents/skills/` | Not verified | Copilot CLI exists | Not verified | Not verified | `context: fork` in VS Code, behind a setting |
| Gemini CLI | Yes. `.gemini/skills/` or `.agents/skills/` in the workspace; `~/.gemini/skills/` or `~/.agents/skills/` for the user | Not verified | Not verified | Not verified | Not verified | Not verified |
| Grok Build (formerly Cursor) | Yes. `.agents/skills/` and `.cursor/skills/` in the project; `~/.agents/skills/` and `~/.cursor/skills/` for the user; also reads `.claude/skills/` | Browser tool page exists, content not read | Terminal UI exists | MCP pages exist, content not read | Automations pages exist, content not read | Subagents pages exist, content not read |

How each host starts a skill:

- Claude.ai, Claude Code, Codex, Copilot and Grok Build pick a skill when the description matches the task. Claude Code, Codex, Copilot and Grok Build also let the user start one by name (`/name` or `$name`).
- Gemini CLI asks the user to approve before it loads the skill body.
- Codex can block automatic use per skill with `agents/openai.yaml`. Claude Code, Copilot and Grok Build can do it with `disable-model-invocation: true`.

Notes on the browser rows:

- Claude in Chrome and the built-in browser: Claude is designed not to see passwords, card details or one-time codes. It is prohibited from bypassing CAPTCHAs. Claude Code says that on a login page or CAPTCHA it pauses and asks the user to handle it. High-risk actions such as downloads need confirmation, and adult and pirated sites are blocked.
- The built-in browser is separate from the user's own. It keeps sign-ins across Cowork sessions and can import cookies from the user's browser, site by site. Whether it refuses CAPTCHAs or payments is not stated on its help page.
- Claude Code with Chrome needs a direct Anthropic plan and `/login`. It stays off with an API key and is not supported in WSL.

Notes on scheduling:

- Cowork scheduled tasks run remotely and keep their schedule when the computer is asleep, unless the task has a folder selected, in which case the computer must be awake with the app open.
- A scheduled run is a fresh session. A connector tool set to always ask can pause it. It cannot use linked finance accounts.
- Claude Code `/loop` lives in one session and recurring loops expire after 30 days. Cloud routines have a one hour minimum interval.

Cursor is now Grok Build. On 1 December 2026 a news report said SpaceX had folded Cursor into the Grok Build brand, and `cursor.com/docs` pages now redirect to `docs.grok.com`. The skills page there is for Grok Build and says it still reads `.cursor/skills/`. Treat "Cursor" as a legacy name.

## Pre-filled page URLs

Replace spaces with `+` or `%20`. A URL the user lacks permission for returns a 404 on GitHub, and a very long URL returns a 414.

| Page | Pattern | Verified? | Source |
|---|---|---|---|
| GitHub new repository | `https://github.com/new?name=NAME&owner=OWNER&visibility=private&description=TEXT` (also `template_owner` with `template_name`). `owner=@me` works while signed in. | Yes, in GitHub docs | GitHub docs, creating a new repository |
| GitHub new release | `https://github.com/OWNER/REPO/releases/new?tag=v1.0.0&target=main&title=TITLE&body=TEXT&prerelease=1` | Yes, in GitHub docs | GitHub docs, automation for release forms |
| GitHub new issue | `https://github.com/OWNER/REPO/issues/new?title=T&body=B&labels=bug,help+wanted&assignees=USER&milestone=M&projects=ORG/1&template=FILE.md` | Yes, in GitHub docs | GitHub docs, creating an issue |
| GitHub new pull request | `https://github.com/OWNER/REPO/compare/BASE...HEAD?quick_pull=1&title=T&body=B&labels=L&assignees=USER` | `quick_pull=1` yes. `expand=1` is not in the docs page: not verified. | GitHub docs, using query parameters to create a pull request |
| GitHub new file | `https://github.com/OWNER/REPO/new/BRANCH?filename=PATH` | `filename` only, from a 2012 GitHub blog post. `value` is not verified. | GitHub blog, creating files on GitHub |
| GitHub Actions secret | Settings, then Secrets and variables, then Actions, then New repository secret. The path `settings/secrets/actions/new` and a pre-filled name parameter are not verified. | No documented URL or parameter | GitHub docs, using secrets |
| Gmail compose | `https://mail.google.com/mail/u/0/?tf=cm&to=A&cc=B&bcc=C&su=SUBJECT&body=TEXT` | Community source only, no Google page found. It says `view=cm` and `fs` are outdated and mobile Safari opens only the inbox. Test first. | Simon Willison's notes |
| Google Calendar event | `https://calendar.google.com/calendar/render?action=TEMPLATE&text=TITLE&dates=20261231T190000Z/20261231T200000Z&details=TEXT&location=PLACE&ctz=Europe/London&add=a@example.com` | Community source only, checked by its author on 19 August 2026. Parameters came from client code, not a Google page. All-day events use `YYYYMMDD/YYYYMMDD` with the end date one day later. | Interaction Design Foundation calendar docs |
| mailto link | `mailto:a@example.com?cc=B&bcc=C&subject=S&body=TEXT` | Yes, in the RFC. Encode line breaks as `%0D%0A`. Putting the address in `?to=` is not recommended. | RFC 6068 |

## gh equivalents

| Task | Command | Note |
|---|---|---|
| Create a repo | `gh repo create NAME --private --description "TEXT"` | One of `--public`, `--private`, `--internal` is needed when not interactive. Add `--source . --push` to publish a local repo. |
| Change visibility | `gh repo edit OWNER/REPO --visibility public --accept-visibility-change-consequences` | The second flag is required. The manual warns of lost stars and watchers, detached public forks and exposed Actions history. |
| Create a release | `gh release create v1.0.0 --title "T" --notes-file NOTES.md --target main` | Also `--draft`, `--prerelease`, `--generate-notes`, `--verify-tag`. |
| Delete a branch | `git push origin --delete BRANCH`, or `gh api -X DELETE repos/OWNER/REPO/git/refs/heads/BRANCH` | `gh pr merge --delete-branch` deletes the branch after a merge. No `gh branch` command is on the manual. The API needs Contents write. |
| Set a secret | `gh secret set NAME --repo OWNER/REPO` | The value is a credential: the user supplies it. Without `--body` it is read from a prompt or standard input. `--body` puts the value in shell history. |
| Delete a repo | `gh repo delete OWNER/REPO --yes` | Needs the `delete_repo` scope. This is a big delete, so it is the user's. |
| Print or open a page | `gh browse [number or path] --no-browser` | `--no-browser` prints the URL. Also `--settings`, `--releases`, `--branch`, `--commit`, `--repo`. |
| Open a PR form | `gh pr create --web` | Opens the PR creation page. Other `gh ... --web` flags (release, repo create) are not documented. `gh issue create --web` was not checked: not verified. |

## Sources

- Agent Skills specification: https://agentskills.io/specification
- Agent Skills overview: https://agentskills.io/home
- Claude Code skills: https://code.claude.com/docs/en/skills
- Claude Code subagents: https://code.claude.com/docs/en/sub-agents
- Claude Code with Chrome: https://code.claude.com/docs/en/chrome
- Claude Code scheduled tasks: https://code.claude.com/docs/en/scheduled-tasks
- Create custom skills (Claude docs): https://claude.com/docs/skills/how-to.md
- Create custom skills (Claude help centre): https://support.claude.com/en/articles/12512198-how-to-create-custom-skills.md
- Use Claude in Chrome safely: https://support.claude.com/en/articles/12902428-use-claude-in-chrome-safely.md
- Built-in browser in Cowork: https://support.claude.com/en/articles/16607400-use-the-built-in-browser-in-claude-cowork.md
- Built-in browser changelog: https://claude.com/changelog/cowork-built-in-browser
- Scheduled tasks in Cowork: https://support.claude.com/en/articles/13854387-schedule-recurring-tasks-in-claude-cowork.md
- Codex skills (OpenAI): https://learn.chatgpt.com/docs/build-skills.md
- Codex for almost everything (OpenAI, 16 April 2026): https://openai.com/index/codex-for-almost-everything/
- Copilot agent skills: https://docs.github.com/en/copilot/concepts/agents/about-agent-skills
- VS Code agent skills reference: https://code.visualstudio.com/docs/agents/reference/agent-skills-reference.md
- Gemini CLI skills: https://geminicli.com/docs/cli/skills/
- Grok Build skills: https://docs.grok.com/build/agents-window/skills
- Cursor folded into Grok Build (report, 1 December 2026): https://thenewstack.io/spacex-cursor-grok-build/
- GitHub new repository: https://docs.github.com/en/repositories/creating-and-managing-repositories/creating-a-new-repository
- GitHub release form parameters: https://docs.github.com/en/repositories/releasing-projects-on-github/automation-for-release-forms-with-query-parameters
- GitHub issue parameters: https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/creating-an-issue
- GitHub pull request parameters: https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/using-query-parameters-to-create-a-pull-request
- GitHub creating files: https://blog.github.com/news-insights/the-library/creating-files-on-github/
- GitHub Actions secrets: https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets
- GitHub REST, delete a reference: https://docs.github.com/en/rest/git/refs#delete-a-reference
- Gmail compose URL (community): https://til.simonwillison.net/google/gmail-compose-url
- Google Calendar event URL (community): https://raw.githubusercontent.com/InteractionDesignFoundation/add-event-to-calendar-docs/main/services/google.md
- mailto URI, RFC 6068: https://www.rfc-editor.org/rfc/rfc6068
- gh manual: https://cli.github.com/manual/gh_repo_create , gh_repo_edit , gh_release_create , gh_secret_set , gh_repo_delete , gh_pr_merge , gh_pr_create , gh_browse
