# Rewind a long conversation

Run from the repository root with a fresh absolute evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/rewind-resume-read.ts
```

The isolated daemon receives a conversation rewind over WebSocket with 20,002
synthetic messages. The provider query and restart are simulated. A second
synchronous transcript read incurs a modeled 350 ms delay.

Check for exit code 0, one deleted message, resume point `keep` and at most
one synchronous read. The proof compares the entire retained transcript.
Compare elapsed times on the same fixture before and after the change.
