# Read finished todo work accounts

Run the isolated daemon proof with Bun 1.4.4 and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/todo-work-accounts.ts verify
```

The proof reads the same synthetic accounts through local WebSocket RPC and
Neo MCP. It checks failed and removed todos, usage from two workers, absent
pack facts, saved coding measurements and per-adapter attribution. Account
turns may predate the interval. Turns ending at or after its upper bound do
not affect usage completeness or attribution counts. Unattributed turns affect
completeness only for todos that reached their worker. A new claim alone
preserves starter attribution. A subsequent delivery to that worker credits
its matching turn and leaves earlier unkeyed usage incomplete. An unkeyed
Claude Desktop turn in the window takes the todo of the worker's keyed turn
before the window, both while that todo is unfinished and once it finishes. An unbound MCP
session receives the Neo admission refusal. A pack sweep catches up three archived
workers of recently finished todos, one named by delivery, one by the saved
start and one reached only by a queued `work.send` notice. The accounts RPC
shows complete usage for all three. The notice's turn also appears when
it predates the start of the queried interval.
The sweep leaves a todo finished more than 24 hours ago untouched. The wrapper
stops the daemon and retains the result JSON and exit log outside the run.
