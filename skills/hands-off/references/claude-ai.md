# Claude.ai and the Claude desktop app

What you usually have here, and how to use it hands-off. Check which tools you actually have before relying on any of them: tool names and availability change.

## Pick the route that needs the user least

1. A connector (MCP tool) for the service, if one is connected. If one exists but is not connected, suggest it in one line and carry on another way meanwhile.
2. The browser: the built-in browser (a pane inside the desktop app, its own persistent sign-ins) or Claude in Chrome (the user's own Chrome and sign-ins). Use the one the user prefers; if it is unavailable, use the other without asking.
3. Computer use, for native desktop apps only.
4. Code execution in your sandbox, for files and data.

A CLI or API refusal in the sandbox (no repo creation, a refused tag push or branch delete) is a reason to switch to the browser, not to hand the step over.

## Opening and filling a page

- Where a URL can pre-fill the page, open it that way (see `prefill.md`), then fill the remaining fields with the browser's form tools.
- Read the page as text or as its accessibility tree to find fields and buttons; take a screenshot only when layout matters.
- Never type into a password, card, one-time code or API key field, even if the user pasted the value into chat. The browsers are designed not to see those values anyway.

## Sign-in, secrets and other floor steps

- At a sign-in form your task needs, use the host's sign-in card tool if you have one (for example a form request tool: the user types into a card you never see). Otherwise open the sign-in page and hand over just the sign-in.
- CAPTCHAs, OAuth consent screens and permission prompts: open the page with everything else done, and hand over the single click.

## Check the user can see the page

Before asking the user to click, check whether the browser pane is showing (the tab-context tool says whether it is displayed, hidden or not open). If it is hidden, tell them to bring it back: Cmd+Shift+B on Mac, Ctrl+Shift+B on Windows, or the globe icon in the side panel, in the desktop app. If they may be reading on the web or a phone, say they need the desktop app on that computer. For Claude in Chrome, name the tab.

## What the host needs a yes for

On Claude.ai, these need the user's explicit yes in chat unless the request already gave it: sending a message or email as them, creating an account, submitting a form with their personal data, accepting terms, granting OAuth permissions, purchases. If the request gave it, do it. If not, do everything up to that click and hand over the one button, together with your other handovers.

## Site and tool approvals

The app may ask the user to approve a site before you act on it. If they have said they allow all sites, never raise it in chat; if a prompt still appears, request the whole site, persistently, so it does not return. Otherwise request every site the task needs at the start, at the widest scope offered.

## Keep going and check back

- Run independent work in parallel (subagents, if you have them) while the user does their step.
- If you have scheduled tasks or a "send later" tool, schedule a check that the user's step landed and finish what depends on it. A scheduled run is a fresh session, so give it a complete brief.
- Use one message to the user for all handovers, and lead your final message with the single next thing they need to do.
