# Long Codex turns

Use a fresh absolute evidence directory and Bun 1.5.0.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/codex-work-status.ts --large-turn
```

The synthetic transcript has 358 MiB of history before an open turn and 5 MiB
of output after it. Compare elapsedMs and bytes in proof.log across revisions.
Require the correct turn with at most 6 MiB read, a busy work.status reply
while resume is held, and exit code zero.
