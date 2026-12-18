# Neo waits for the oldest progress deadline

Use the isolated [verification setup](../SKILL.md). Give each run a fresh
absolute evidence directory.

```sh
V=.claude/skills/verify
HYPERNEO_SPACE=off bash "$V/proof-run.sh" /absolute/fresh/events "$V/neo-attention-external-events.ts"
HYPERNEO_SPACE=on bash "$V/proof-run.sh" /absolute/fresh/sweep "$V/neo-attention-sweep.ts"
```

In `external-events-round.json`, check that two review updates remain pending
on settle. The helper advances the clock to half a second before the first
deadline. The real timer commits a single progress round. Check that
`waitedMs` is at least 600000 and the deferred session message matches the
round, with both reviews and no replay.

In `neo-attention-sweep.json`, inspect the consecutive pages from a single
sweep. Each fits in 4096 UTF-8 bytes. The first reports the omitted steps
and the next continues without repeating them. A new stall appears immediately.
Its next tell reaches a helper after four hours and ten minutes. The human
chat shows one escalation when the stall lasts a day.
