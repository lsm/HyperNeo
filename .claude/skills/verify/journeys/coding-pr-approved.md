# PR approval follows the repository’s saved policy

Use shared SKILL.md isolation and the guarded wrapper:

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/coding-pr-approved.ts verify
```

The helper owns a real daemon on an ephemeral non-8399 port, fresh HOME/data,
a synthetic Neo session and a refusing gh executable that answers only this
run’s PR-head, paginated-review and required-check metadata. External HTTP is
refused. Its WebSocket authenticates against the isolated daemon. There is no
provider, model, live GitHub or live database.
Its startup observer captures the actual Neo service without replacing checks,
retirement or operation handlers. Background jobs and coding-ledger sweeps are
stopped; installed coding checks still run through the actual todo runner and
question sweep. The public saved-preference operation configures only this run.

Observe real neo.todo.add check and neo.question.ask retireWhen receipts for
{pack:"coding",kind:"pr_approved",params:{url}}. Wrong-bot or old-head approval
leaves both open. The configured bot’s current-head approval completes the todo,
retires the matter-level card with full-head evidence, releases its waiting todo,
and fabricates no human answer. The metadata stub appends a COMMENTED review
after approval; the prior approval must still finish the todo and retire the card.
The new-head case repeats with a trailing PENDING review. Neither non-decision
may erase approval, and neither can supply approval by itself. CI does not substitute for bot approval or block
that policy’s approval check; this is not authorization to merge.

Push a new head: its card stays open until a review on that head approves it.
Under ci_only, pending/failed required checks remain unmet and positive green
required-check evidence passes without consulting reviews. Under human, even
all-green facts never retire a card automatically. A failed review read or a
push during collection stays open; a later successful current-head read retires.
The head and saved policy are confirmed again before returning success.

Keep observed.json, receipts.json, requests.jsonl, proof.log and wrapper exit
status. Focused contracts cover latest review supersession (including dismissal),
case/REST bot login aliases, multiple pages, malformed URLs/facts, policy changes
during collection, and absent policy. Existing pr_merged, question-retirement and
review/gate contracts must still pass. The helper closes its WebSocket and daemon
in finally and the wrapper removes temporary data immediately. This is operation
and native metadata-reader proof; browser layout, real GitHub and deployment
remain unverified. PR approval is a fact check, not the manual merge/QA gate.

The focused compatibility run must include neo-packs.test.ts and
neo-file-packs.test.ts: their built-in and adopted file-pack catalogs cover the coding description and guidance visible to Neo.
After the shared resource check, run from packages/daemon:

```sh
bunx vitest run --config vitest.config.ts tests/unit/1-core/operations/{coding-pr-approved,neo-packs,neo-file-packs,neo-coding-todo-prs,neo-coding-todo-policy,neo-coding-review,neo-coding-merge-gates,neo-coding-merge-operation,neo-coding-pr-ledger,coding-daemon-merge,neo-question-retire-when}.test.ts
```

Bot identity must agree with the existing manual gate, ledger state and daemon
admission gate: case matches the same login, and GitHub's trailing [bot] marker aliases only
a known Bot actor. A User or missing actor type cannot impersonate a configured
suffixed bot; the regular approval proof exercises that collision before the
legitimate Bot passes. Run the actual recorded manual
admission RPC with that alias through the shared wrapper as well:

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/alias-evidence-directory .claude/skills/verify/coding-merge-admission.ts --bot-alias
```

The fixture uses fixture-bot in saved policy and fixture-bot[bot] on the paginated
review. A passing gate must return its recorded SHA-pinned command and execute no
merge. Keep its observed.json and gh.jsonl along with the approval-check proof.

Also run coding-merge-admission.ts with --human-collision through the shared
wrapper in a fresh evidence directory. The fixture seeds a saved suffixed login directly (the current preference tool
refuses suffixes). The real operation must refuse a User
named fixture-bot against saved fixture-bot[bot], with no merge receipt written.
After replacing that synthetic author with the real Bot identity, all ordinary
manual admission checks must still pass. GraphQL ledger review authors carry
`type: __typename`; REST authors retain `user.type`.
