# Show a clipboard approval card from stored facts

Use the isolated RPC setup in SKILL.md with the built web bundle, Playwright
in `NODE_PATH` and `VERIFY_BROWSER` set if needed. A synthetic Desktop socket
peer answers `clipboard_status`; no provider or model ports are used.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/clipboard-action-card.ts
```

A worker reports `clipboard_clear(secret_copy=true)` and
`clipboard_save(filename)` actions. Path filenames, a clear without
`secret_copy`, a clipboard tool under a window kind and a worker-supplied
snapshot are refused before any host read; a window action without its target
is still refused. Each accepted report reads `clipboard_status` for the PID
once and stores the bundle, change count, type, byte length and, for save,
the new file in the task workspace. The card text comes from those facts,
never the worker summary or Neo's relay wording. The web card shows both save
effects, the exact file and that the worker can read it at 1280px and 390px.

Approving either card spends it with `clipboard_approval_unavailable`: no
clear or save reaches the host and no file appears. A unique host string is
absent from the cards and the audit.

Keep the wrapper exit status, `observed.json` and the card screenshots.
Run `worker-action-input.ts --card` from
[the window action journey](worker-action-card.md) as well to show window
approvals still require their original evidence.
