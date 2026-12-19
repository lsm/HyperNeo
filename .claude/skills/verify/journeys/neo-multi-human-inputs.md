# Root Neo exposes every consumed human ID for the active turn (#13596)

Follow `../SKILL.md` isolation with Bun 1.5.0 first on PATH. Run the resource
preflight and the helper through `proof-run.sh`, passing an absolute evidence
directory outside the checkout:

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /private/tmp/hyperneo-multi-human-evidence \
  "$PWD/.claude/skills/verify/neo-multi-human-inputs.ts"
```

The helper binds its own ephemeral loopback Anthropic-compatible model server,
so skip the fixed 8000/8001 port preflight. `proof-run.sh` scrubs the parent
environment, creates a disposable HOME/data/TMPDIR, saves `proof.log`,
`run-status.json` and `multi-human-inputs.json` to the evidence directory, and
removes the temporary daemon data on exit. The helper refuses to start if any
provider or GitHub token variable is set, disables external registry MCP
servers, uses a refusing `gh` stub, and disables SDK OS sandboxing for this
transport and operation proof only.

The installed Claude Agent SDK starts against the real daemon. The human sends
two distinct messages back-to-back before the first model round completes, and
a teammate system message arrives in the same turn. When the scripted model
calls the real MCP `neo.question.ask` without `replyTo`, the published card
reply's `sourceMessageIds` must contain exactly the two human message IDs and
must not contain the teammate system ID. After the turn result resets the
scope, a third single-human turn must produce a card reply naming only that
third ID, with `cardReplyCount` 2.

`run-status.json` reports `{"exitCode":0}` and `multi-human-inputs.json`
records `batch.consumed` (two IDs), `batch.systemExcluded: true`, and
`afterReset.single` (one ID). Retries and superseded-attempt clearing are
covered by `question-input-origin.test.ts`. The Stop-hook reminder consumer is
step 3 of the stale-card design and is not exercised here. No web or mobile
rendering is claimed.
