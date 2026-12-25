# Stage a worker's desktop action request

Use the isolated RPC setup in SKILL.md. This journey runs an ephemeral daemon
and a synthetic Desktop host over the daemon's control socket. It needs no
provider turn or model ports.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/worker-action-input.ts
```

Send questions through the authenticated worker session door. The worker's
todo grants Chrome while the ask also includes 1Password. A question naming
1Password returns `action_app_not_approved`. Return without an element or point
returns `action_target_required`. Token-targeted Return and click requests and a coordinate click without a revision return
`action_ui_tree_revision_required`. Adding the revision lets both token requests stage a report. A multiline summary, a supplied snapshot, a forged
approval field, and a `repeatable: true` action fail input validation. These
refusals leave the host untouched.

With both apps granted on the todo, the host still receives only
`get_window_state` for the requested pid and window, with Chrome as its sole
app. A host refusal reaches the worker. When the read succeeds, click, drag
and zoom each stage a report using their own coordinate fields, and Return
stages one using an element token. Zoom's observation schema has no revision
field. Staging uses a separate read session and opens no card. The host
receives zero effect calls.

Read `space.audit.list` over the human RPC door. Each scoped host read creates
one `desktop.call` entry naming the worker, todo, tool, app, call ID and
outcome. A host refusal keeps its reason. A closed connection records an
unknown outcome and the connection error.
Window data and proposed call arguments stay out of the audit log.
Keep `observed.json`, `cleanup.json` and the wrapper exit status.
The synthetic host proves the daemon protocol and app scope. The real Desktop
host, card rendering and approved dispatch have separate verification.

## A question sent after the request

Add `--question-after`. The worker asks to press YES, then sends a plain question
before Neo relays the request. Expect `approval_waiting` for the question, an
accepted report without options, a card that carries the click, and one click
after Approve. Once the card is open, a later question is accepted. On `dev` from
before this change the card has no click, and Approve sends nothing.
