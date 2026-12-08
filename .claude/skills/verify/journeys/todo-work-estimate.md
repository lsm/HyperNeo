# Todo work estimates at admission

Run the isolated daemon journey from the repository root.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/todo-work-estimate.ts verify
```

The journey invokes todo add, matter proposal and todo edit through the Neo MCP
handler. It checks missing and unknown kinds, invalid estimates, the enabled
coding pack, and the immutable estimate in the public matter read. An internal
daemon add may still omit both fields. The coding target decision reads saved
routes for a classified review and for a todo with no classification. It
resolves both against a synthetic model catalog without launching workers.
The journey seeds a
historical matter so it can exercise the accepted matter's draft path. It starts
an isolated daemon on an ephemeral loopback port and stops it after reading.
There is no model call or browser. Keep the JSON and the wrapper exit status.
