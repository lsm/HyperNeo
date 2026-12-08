# Resume a todo after an interrupted start

Run the guarded proof from the checkout under test with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/todo-start-recovery-activation.ts verify
```

The helper seeds the persisted claim left by a restart, supplies a transcript
from a synthetic driver, and runs the real runner refresh and writer. Read the
Work card through `neo.matter.read` over WebSocket. It should be doing with its
original report and the recovered worker ref. No second worker should start.

The helper also holds a WAL lock and injects a write fault to check that the
card stays unchanged until recovery commits. A ref bound before the recovery
read should be preserved. Repeated refreshes should stay quiet. The wrapper
saves the RPC and writer evidence in `todo-start-recovery-activation.json`.
This uses synthetic driver replies and exercises the Work card RPC.

A peer fixture reports activity older than the local claim and omits the
recent-input snapshot. The worker appears on the second discovery page. The
exact history lookup must restore its worker link without another dispatch.
A capped input
window stays pending and creates an overdue notice. A failed input is ignored.
Once the HyperNeo history has a consumed input with the marker, recovery
restores the worker link even though the status window still omits it. A
project mirror failure surfaces as an operation fault.

The same proof holds a driver start while the daemon shuts down, then releases
the driver and reopens the database read-only. The admitted todo should retain
the worker ref and work submitted during shutdown should still be queued.
