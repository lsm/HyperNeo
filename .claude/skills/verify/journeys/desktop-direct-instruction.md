# A direct desktop instruction needs no approval card

Use the isolated daemon on macOS, where Safari resolves by bundle id. A human
message reaches a Neo session over RPC, and Neo adds the todo through the
operations MCP door. No model, key or Desktop host is used, so the check stops
at the daemon's consent decision for `desktop.call`.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/desktop-direct-instruction.ts
```

The message "Use Safari to find the March invoice" opens a matter. Adding a
todo with that message as `input` and `desktopApps: ["com.apple.Safari"]` must
succeed. The todo lists Safari with `seen: "all"`, the matter lists no apps,
and `desktopConsent` passes for the stored row. A second add in the same matter
without `input` still fails, and so does an add whose `input` is a reply to a
card.

Pass `--before` on a tree without this change: the first add fails with
`desktop_app_not_approved`.
