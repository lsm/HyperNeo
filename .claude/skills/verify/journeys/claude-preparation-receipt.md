# Claude Desktop preparation cost

Run the [Claude worker model journey](claude-worker-model.md) with fresh evidence.
The isolated daemon starts a worker against the loopback model before the
synthetic Desktop import. Check that the start response names the completed
preparation turn and separately identifies the first task input. The delivery
keys must include both the task receipt and the turn ID read from the transcript.
This lets the preparation keep its original todo when another todo reuses the worker.
