# Standalone Neo goal storage

From the worktree root, run with a fresh synthetic HOME, data directory and DB:

```bash
RUN=$(mktemp -d /private/tmp/neo-standalone-goals-XXXXXX)
mkdir -p "$RUN/home"
env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test \
  HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=error \
  bun .claude/skills/verify/neo-standalone-goals.ts "$RUN"
```

The helper owns an ephemeral loopback daemon, stops background jobs, refuses all
GitHub calls with a stub and uses no model or keys. It calls the public WebSocket
operation door to create and read a goal, read ten journal rows seeded in its
synthetic DB, and archive and reopen the goal. It restarts only its own isolated daemon and reads the same
goal and journal again. The matter is a synthetic fixture. Race two real create requests on it.
Exactly one links the goal. The other request and a retry after restart must
return `ask_has_goal`, and the list must contain only the original goal.

On a second open matter, submit the same request with a mandate reference and
revision twice. Both calls and a retry after another daemon restart must return
the same goal. Changing the revision must return `ask_has_goal`. Inspect the
list for exactly one goal per matter. This tests receipt recovery only and does
not grant or verify permission to spend.

Pass: `evidence/neo-standalone-goals.json` retains the RPC receipts, zero Space
goals/events, ten journal rows, the same reopened goal,
retained ask link, and no foreign-key violations. Both daemon instances close in
finally. Before the fix, the public create succeeds but the storage assertion
fails with one Space goal/event and no `neo_goals` table.

No Space event is written by Neo goals.

From `packages/daemon`, run:

```bash
bunx vitest run tests/unit/1-core/operations/neo-goals-migration.test.ts \
  tests/unit/1-core/operations/neo-standalone-goals.test.ts \
  tests/unit/1-core/operations/goal-session-operations.test.ts \
  tests/unit/4-space-storage/storage/neo-conversation-wakes.test.ts
```

The upgrade fixture preserves 266 synthetic asks, their parent/todo/question
links, rowids, indexes, triggers, genuine Space goals/events and legacy Rooms
goals. Nonempty legacy session goals/journal or invalid goal links must refuse
without changing schema/data or marking migration 444 complete. Wake title and
journal additions stay visible through the existing conversation reader.

A real autonomous goal run and GUI are not exercised here. Before publishing,
recheck migration-number 444 against dev and all open PRs and read live row counts
only: if a legacy session goal/journal appears, preserve it and stop for an
explicit migration decision. Never empty a table to make migration succeed.

After restart the helper tries to finish the matter while the goal is active
and drop it while paused. Both attempts must return `goal_outstanding`.
Read the matter back as open, then stop the goal and verify dropping succeeds.

Open a second client before racing two local requests with a fresh newMatterId.
It must receive one `neo.changed` event and immediately read the linked goal
from the committed matter without reconnecting. After restarting,
replay the same request and read the matter by ID. Expect the same goal
on all three responses, one new goal in the list and a matching matter.
Reusing that ID with a different title or a higher step limit must return
`matter_taken`. Read back the original one-step limit after restart.
Try a fresh preview ID with a shorthand reference to the same pull request.
The coding pack should recognize the open work and return `ask_open`.
Repeat against an unanswered proposal. Its original card must stay open
and no goal may start for that work.
