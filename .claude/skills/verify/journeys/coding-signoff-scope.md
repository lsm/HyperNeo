### Scoped signoff and terminal owner delivery

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/coding-signoff-scope.ts
```

The helper starts a real isolated daemon on an ephemeral port with a fresh synthetic
DB. It sets repo preferences through RPC and runs production coding-pack sweeps
against synthetic GitHub responses. Exact-head bot approval and green CI must
move a code-only PR to `approved_green` while a design PR stays `waiting_human`.
Switching to a `label:needs-human` rule must let the PR with a complete empty
label list stay `approved_green`, while a PR carrying that label waits for a
human. The ledger used to hold both merely because a label rule was configured.
The helper explicitly saves synthetic watches and awaits session observations;
otherwise today's empty default watch list makes the old journey inconclusive.

It also exercises `mergeBy` through the public preference RPCs: unanswered stays
unsaved and defaults to owner, invalid values are refused, and daemon reads back.
The coding pack's pure admission gate admits an unowned eligible PR, skips owner
execution, stale CI and unresolved threads, reports GitHub read failure and
requires human sign-off for human policy. The refusing GitHub stub must produce visible read holds; no merge
command is invoked. Complete chronological review facts and required-check/thread
observations must belong to the current head; incomplete reads use read_failure.
Unit contracts cover stale/wrong/revoked bot approval and label/path matching.

With daemon execution selected, the worker receives no approved-green merge
instruction. Its durable worker-input queue must accept one merged notice and one
closed notice. Another identical read must add nothing. The daemon snapshot,
ledger and accepted worker inputs are retained in `signoff-scope.json`.
Every run shuts down its daemon and socket in `finally`.

The isolated run verifies worker-input acceptance with synthetic GitHub reads.
Model consumption and live GitHub transport are outside this proof. Synthetic
ledger tests cover signoff with incomplete changed-file lists.


The pure gate fixtures record requiredCi.count=1 as well as their observed head
and passing result. A missing count is unreadable under the zero-check policy;
these synthetic nonzero fixtures must not rely on an omitted value being green.
They also record passingCommitStatus=true: automatic admission requires GitHub's
CLEAN/HAS_HOOKS status even when the required-check list is empty.
