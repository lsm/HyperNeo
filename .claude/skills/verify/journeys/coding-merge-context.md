# Saved merge facts in coding context

Use shared SKILL.md isolation and resource checks. Run heavy jobs serially.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/worker-evidence .claude/skills/verify/worker-provenance.ts 0 --merge-facts
bash .claude/skills/verify/proof-run.sh /absolute/fresh/event-evidence .claude/skills/verify/pr-event-restart.ts --merge-facts
```

The worker mode extends the existing native provenance fixture. It saves coding
preferences through the real public operation and starts coding todos in an
existing worker through production MCP operations.
The actual synthetic Claude Desktop inbox writes the input into its transcript.
That delivered input must contain review_bot, hyperneo-ai-test, docs/design/**
and the effective owner merge executor. The second task uses `pr_merged` with
empty params, a recorded named repository and a prose link to another
repository: the recorded repository must supply the merge policy with a newly
saved daemon executor, and the prose link's repository must not appear.
Keep observed.json, proof.log and the wrapper's run-status.json. Existing provenance and retained-identity checks
still run. This proves the production pack hook and native delivery path,
not provider consumption or native UI rendering.

The event mode seeds the same preferences in the isolated database, records a
real durable changes-requested transition, restarts the daemon, and runs the
production coding-pack sweep. Exactly one durable input to the PR owner must
contain the facts. Repeated sweeps must preserve the same input.
An aged owned PR then escalates to Neo; its real mailbox input must contain the
same data. Keep pr-event-restart.json and run-status.json. No model, provider,
live database, port 8399 or external service is used. Both helpers remove their
owned temporary daemon data after saving evidence.

Factory-level contracts cover worker briefs, recorded todo repositories and
start-place remotes for `pr_merged` checks with empty params, ignoring task
prose, the ask-Neo fallback when no repository resolves, non-coding todos using
core `withWorkGoal`, missing settings, unchanged saved preferences, current
settings on a retried PR event, reminders, Neo escalation and the owner the
ledger sweep records. From packages/daemon, after the resource check:

```sh
bunx vitest run --config vitest.config.ts tests/unit/1-core/operations/{coding-merge-context,neo-coding-pr-events,neo-coding-pr-sweep,neo-coding-pr-ledger-owner,coding-pr-event-routing-db,neo-coding-pr-ledger,neo-coding-stage-facts,neo-todo-runner,neo-packs,neo-file-packs}.test.ts
```

Saved settings are descriptive data; no new instruction forbids questions or
authorizes a merge. The default executor remains owner and missing review
settings are explicit. Notification reads use the existing DB gateway; the
synchronous worker hook reads through the same repository policy reader.
Browser layout, real GitHub decisions and deployed behaviour are unverified.

The helper seeds an accepted historical ask for its unrelated work fixture.
Use new-work-source.md for the real proposal and human-approval path.
