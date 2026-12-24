# Turning the GitHub source off for session events

Prove that the watcher obeys the daemon's own saved setting, with or without Space.
A synthetic `gh` on the daemon's `PATH` answers the GitHub API paths and all direct
HTTP is refused, so no key or network is used. Run from the worktree root, once per
mode, with a fresh absolute evidence folder outside the checkout:

```bash
HYPERNEO_SPACE=off bash .claude/skills/verify/proof-run.sh /absolute/fresh/off \
  .claude/skills/verify/session-events-source-off.ts
HYPERNEO_SPACE=on bash .claude/skills/verify/proof-run.sh /absolute/fresh/on \
  .claude/skills/verify/session-events-source-off.ts
```

A session subscribes to a pull request and one poll reads it. The proof then calls
`space.github.disable` for the `sessions` scope, adds a review to the stub, subscribes
again and polls. `session-events-source-off.json` must show `offRequests: 0`,
`offEvents` equal to `quietEvents`, and `offSettings.enabled: false`. After
`space.github.enable` the next poll must show `onRequests` above zero, one
`review_submitted` entry in `onEvents`, and one saved session message in `messages`.

With Space off, `space_external_event_source_configs` must not exist. With Space on, a
row already in that table must be unchanged (`oldCopyUntouched: true`): the daemon no
longer reads or writes it. No model turn runs, so the message stays `enqueued`.
Polls run through `space.github.pollOnce`; the timer path and real GitHub are not
covered here.
