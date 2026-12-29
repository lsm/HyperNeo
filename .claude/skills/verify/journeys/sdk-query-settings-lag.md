# Resume a Claude SDK query on slow storage

Use pinned Bun 1.5.0 and fresh absolute evidence directories on an isolated test host.

```sh
proof=.claude/skills/verify
bash "$proof/proof-run.sh" "$EVIDENCE/settings" "$proof/sdk-query-settings-lag.ts"
bash "$proof/proof-run.sh" "$EVIDENCE/cancel" "$proof/sdk-query-settings-lag.ts" cancel
bash "$proof/proof-run.sh" "$EVIDENCE/recovery" "$proof/sdk-recovery-lag.ts"
bash "$proof/proof-run.sh" "$EVIDENCE/validation" "$proof/sdk-recovery-lag.ts" --validation
```

An isolated daemon resumes a synthetic conversation over WebSocket with a scripted SDK.
The settings write waits 1,200 ms. An unrelated session read must finish within
500 ms of the write starting. Expect one async write, zero sync writes, and one SDK
launch with the original resume ID and a private settings file that is removed when
the query stops. The cancel run resets the query during the write. Expect zero
launches and zero settings files left behind. Check that the transcript bytes stay
identical in both runs.

The recovery and validation runs delay the transcript lookup and validation
separately. They must both exit 0 with a session read under 250 ms.
