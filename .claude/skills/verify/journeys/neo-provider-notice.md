# First message without a provider

Use a fresh absolute evidence directory and an available mock port 8000.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-provider-notice.ts
```

Send one message through Neo with no provider. Fail the first notice write.
Check that the existing retry succeeds and the snapshot and
live event carry the notice while only regular chat saves it as text.
Add the local mock provider without resending. The notice must clear in both
places with the same working list, and the queued message must get one reply.
