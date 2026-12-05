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
returns `action_target_required`. A multiline summary and a forged approval
field fail input validation. These refusals leave the host untouched.

With both apps granted on the todo, the host still receives only
`get_window_state` for the requested pid and window, with Chrome as its sole
app. A host refusal reaches the worker. When the read succeeds, a click with a
point and Return with an element token both stage a report. Neo's relay path refuses
to open a choice card until action cards are available. The host receives zero
effect calls. Keep `observed.json`, `cleanup.json` and the wrapper exit status.
The synthetic host proves the daemon protocol and app scope. The real Desktop
host, card rendering and approved dispatch have separate verification.
