# Todo work estimates at admission

Run the isolated daemon journey from the repository root.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/todo-work-estimate.ts verify
```

The journey invokes todo add, matter proposal and todo edit through the Neo MCP
handler. It checks missing and unknown kinds, invalid estimates, the enabled
coding pack, and the immutable estimate in the public matter read. It seeds a
historical matter so it can exercise the accepted matter's draft path. It starts
an isolated daemon on an ephemeral loopback port and stops it after reading.
There is no model call or browser. Keep the JSON and the wrapper exit status.
