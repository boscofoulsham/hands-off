# Pages that open already filled in

A URL can fill a form before the page even loads. Use it only for values that are fine to sit in a browser history and server logs: names, titles, tags, branch names, release notes you wrote. Never put personal details, secrets, or anything from the conversation or the user's files into a URL. For those, open the page and type into the form with the browser's form tools.

Encode values (spaces as `+` or `%20`). After opening, check every field before you hand over.

## Documented by GitHub

| Page | URL |
|---|---|
| New repository | `https://github.com/new?name=NAME&owner=OWNER&visibility=private&description=ABOUT` |
| New release | `https://github.com/OWNER/REPO/releases/new?tag=TAG&target=BRANCH&title=TITLE&body=NOTES` (add `&prerelease=1` for a pre-release) |
| New issue | `https://github.com/OWNER/REPO/issues/new?title=TITLE&body=NOTES&labels=LABEL` |
| New pull request | `https://github.com/OWNER/REPO/compare/BASE...HEAD?quick_pull=1&title=TITLE&body=NOTES` |

## No documented URL

- GitHub Actions secret: open the repository's Settings, then Secrets and variables, then Actions, then New repository secret, and type the name yourself. The value is the user's.
- Email and calendar: open a new message or event in the user's mail or calendar app and fill it with the form tools, or use a connector if one is connected. Undocumented compose and event URLs exist but change without notice, and the content usually holds personal details, so do not use them.

If a service has no pre-fill URL, open the page and fill it in. The URL is a shortcut, not a requirement.
