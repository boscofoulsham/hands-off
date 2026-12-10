# Claude Code and other terminal agents

## Routes, most direct first

1. The CLI for the service (`gh`, `git`, the cloud provider's CLI), run yourself.
2. The service's API through its CLI (for example `gh api`).
3. The browser, if you have one (Claude in Chrome with `claude --chrome`, or a browser MCP server).
4. A pre-filled URL the user opens (print it, or open it with `open` on macOS or `xdg-open` on Linux), only when nothing above can do the step.

A refused command is not the end. If a tag push is refused, publish the release from the release page; if branch deletion through git is refused, try the API, then the branches page. Stop only at a safety control: a credential, a permission prompt, a sandbox or policy refusal.

## gh, for common steps

| Step | Command | Whose? |
|---|---|---|
| Create a repo | `gh repo create OWNER/NAME --private --description "..."` | Yours |
| Change visibility | `gh repo edit OWNER/REPO --visibility public --accept-visibility-change-consequences` | Yours, when asked for |
| Publish a release | `gh release create v1.2.0 --title "..." --notes-file NOTES.md --target main` | Yours |
| Merge a PR | `gh pr merge N --squash --delete-branch` | Yours |
| Delete a branch | `git push origin --delete BRANCH` or `gh api -X DELETE repos/OWNER/REPO/git/refs/heads/BRANCH` | Yours |
| Set a secret | `gh secret set NAME --repo OWNER/REPO` reads the value from a prompt | Name: yours. Value: the user's |
| Delete a repo | `gh repo delete OWNER/REPO --yes` | The user's (big delete) |
| Print a page URL | `gh browse --settings --no-browser`, `gh browse --releases --no-browser` | Yours |
| Open a PR form | `gh pr create --web` | Yours |

Never pass a secret value on the command line (`--body` lands in shell history). Let the user type it at the prompt, or open the secret page with the name filled and hand over the value field.

## Permission prompts

Claude Code asks the user before some tools run. Approving is theirs. Ask for everything the task needs at the start, prefer commands already allowed, and do not trigger the same prompt twice.

## Keep going and check back

- Run independent work in parallel with subagents, each owning separate files.
- `/loop` can re-check something inside the session. Cloud routines run on a schedule (one hour minimum). Use one to confirm the user's step and finish what depends on it.
- Verify your own work before you report: run the tests, read CI status (`gh run list`, `gh api repos/OWNER/REPO/commits/SHA/check-runs`).
