# Desktop control ignores saved model-routing rules

A todo with `desktopApps` starts on its Desktop Control Models list even when
saved model-routing routes and rules point elsewhere. An explicit listed
`target.model` still wins over the list order.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/desktop-control-routing.ts
```

The runner starts an isolated in-process daemon on a random port with its own
HOME and database and no provider keys. It registers three loopback custom
endpoints (`other-route`, `desk-first`, `desk-second`), saves `desk-first` then
`desk-second` as the Desktop Control Models list, and saves an `operate` route
and `only` rule that allow only `custom:other-route/other-route`. Neo then adds
a todo with `desktopApps`, a `coding` `issue_closed` check and `workKind`
`operate`, and the daemon starts it.

Pass prints:

- `desktop control routing skipped PASS model=desk-first`: the worker is
  `worker.desktop` and started on the first listed model, not on the saved
  route, with no `desktop_model_not_in_list` refusal and one model request for
  `desk-first`.
- `desktop control explicit pick kept PASS model=desk-second`: a second todo
  naming the listed `desk-second` starts there.

`$EVIDENCE/desktop-control-routing.json` records the saved list, route, rule
and both started workers. The model server is synthetic; no model turn drives
the desktop apps. The wrapper exit status and `run-status.json` are the proof.

Negative control: without the coding session-target skip for desktop-control
todos, the first todo blocks with `desktop_model_not_in_list: other-route must
match one entry in the desktop-control model list`.
