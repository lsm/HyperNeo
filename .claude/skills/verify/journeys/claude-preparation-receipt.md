# Claude Desktop preparation cost

Run the [Claude worker model journey](claude-worker-model.md) with fresh evidence.
The adapter prepares the worker against the loopback model. After the synthetic
Desktop import, the daemon's remote control wrapper delivers the first task
and adds its receipt to the start response. The proof compares both keys with
the first two recorded turns. Check that `observed.json` reports two delivery
keys under `start` with both `preparationMatched` and `taskInputMatched` true.
This lets the preparation keep its original todo when another todo reuses the worker.
