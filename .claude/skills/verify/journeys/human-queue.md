# The snapshot lists what waits on the human, with each todo's owner

Use the shared in-process RPC proof setup in SKILL.md with
`PROOF=.claude/skills/verify/human-queue.ts`. No provider turn, HTTP model
mock, or 8000/8001 preflight is needed.

The helper owns a real daemon on an ephemeral port and a fresh synthetic DB.
It seeds three asks: one with a card on one todo, a todo with no worker and a
todo that depends on it; the second with a card the human holds through
`neo.question.hold` and a todo nobody approved yet. A third ask holds three
todos whose PR the coding pack still chases, from synthetic PR and ledger rows:
one started with a send target, one with no instruction and one with an
instruction and no target. It reads `neo.snapshot`
over actual WebSocket RPC as the local user.

`humanQueue.items` lists the waiting card (`step: you`) with its todo, the
held card (`step: held`), and each uncovered todo in its four-state place
from `neoStepPlace`: the one with no worker and the unapproved one are Neo's
turn under Working (`waitingOn: neo`); the dependent one waits on its
prerequisite and the PR todo waits on the pack with the pack's status line as
its `reason`, both under Waiting. The PR todos with no instruction or no target
are Neo's turn under Working even though their pack check is unmet: Neo's own
step and a missing instruction come before the pack wait. A todo under a card is not listed again.
`humanQueue.counts` gives you, working, waiting and held per ask.

It also calls `neo.todo.add` with no instruction over the same RPC door and
expects the `work_missing` refusal.

For the legacy card-blocker cleanup, run
`python3 .claude/skills/verify/legacy-card-blockers.py` from the repository root.
It must report zero stored blocker references outside historical migrations.
Run `python3 .claude/skills/verify/legacy-card-blockers-test.py` to check that
raw SQL comparisons and writes are caught while historical migrations are skipped.
Run the `card-wait` phase of [the web journey](human-queue-web.md) to confirm
that the Inbox still moves the step to Working after the card is answered.

`evidence/observed.json` keeps every RPC reply; `evidence/cleanup.json`
confirms owned daemon cleanup. This proves the snapshot field, not any client
view, which later steps add.
