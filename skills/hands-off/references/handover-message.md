# The handover message

One message, sent once, when every step you can do is done or running. Lead with what the user needs to do. Keep the rest short.

```
Your turn, one step: [page name] is open in [the browser pane / your Chrome tab "..."], with everything filled in. Press [button], because [it pays / it deletes X for good / it needs your password / your platform needs your yes].

[If there is more than one step, number them in order, each with the page, the single click or field, and why it is yours.]

Done meanwhile: [what you did, one line each].
Defaults I chose: [choice] (one line each).
Still running: [work that does not wait on the user, and that you will finish].
```

Rules:

- One click or one field per step. If a step needs more than that from the user, you have not finished your part.
- Name the button exactly as the page shows it.
- Say why each step is theirs in a few words. If you cannot say why, it is yours: do it.
- Never include "go to", "navigate to" or "click through" directions for a page you could have opened.
- Never ask "want me to...?" for something on your pile.
- If the user is away, say what you will do when they are back, and schedule a check if you can.

## Worked example

Request: "Renew the hosting plan for the studio site and point the new staging subdomain at it."

Good handover:

```
Your turn, one step: the hosting renewal page is open in the browser pane, plan and billing period filled in. Press "Confirm and pay", because payments are yours.

Done meanwhile: staging subdomain record added and saved; DNS check passes.
Defaults I chose: kept the current plan and annual billing, as last year.
Still running: nothing; once the renewal shows as paid I will confirm the site stays up.
```

Not this:

```
To renew, log in to your hosting dashboard, go to Billing, click Renew, choose the plan and pay. Then go to DNS settings and add a CNAME for staging. Want me to help with the DNS part?
```
