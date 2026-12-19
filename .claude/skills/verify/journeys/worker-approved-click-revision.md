# Approve a click while its window changes

Run the isolated daemon with a synthetic Desktop host. The journey uses the
worker session door and the human approval RPC. It needs no provider or native
input.

```sh
VERIFY_PROOF_PREFIX=click- bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/worker-action-input.ts --stale-click
```

The first approved click reaches the host with a fresh token. The host observes a
new revision before input and refuses it. The same card completes after a new
read finds the same target in the same window and one click uses that read's
token, revision and session.

Repeat with a missing target, an ambiguous target, changed context, a second
stale revision and a stale reply that reports dispatch. An approved keypress
with a stale refusal is sent once more, like a click, and completes. Read each
card's outcome through the matter RPC. Each refusal records zero confirmed inputs. Keep the wrapper
exit status and `observed.json`.
