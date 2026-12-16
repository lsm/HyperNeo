# Rewind a long conversation

Run from the repository root with a fresh absolute evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/rewind-resume-read.ts
```

The isolated daemon receives a conversation rewind over WebSocket with 20,002
synthetic messages. The provider query and restart are simulated. The
proof delays the transcript read by 350 ms and sends a concurrent session
request when the read starts.

Check for exit code 0, one deleted message, resume point `keep`, one async
read and zero synchronous reads. The session request must finish in under
250 ms. Compare `readMs` on the same fixture before and after the change.
The proof also compares the entire retained transcript.
