# A queued Codex Desktop reply satisfies its todo

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/codex-worker-response.ts
```

The isolated daemon starts with a synthetic todo whose worker reported nothing
left to do. Its last queued send saved a Codex client message ID and no
transcript receipt. A human turn with identical prompt
text leaves the check unmet. After the rollout records the queued input's exact
client ID and its terminal reply, the regular driver refresh completes the todo
with that reply, even when a later human turn has its own reply. Evidence is
`codex-worker-response.json`.
