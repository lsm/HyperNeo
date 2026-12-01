# Owned Cursor CLI turns write their work session row

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh /absolute/evidence \
  .claude/skills/verify/cursor-work-session-row.ts 9393
```

Cursor CLI and Antigravity CLI turns that this daemon starts write their
`work_sessions` row at turn start and when the turn ends. At startup, rows of
those adapters left `running` by an earlier daemon are rewritten as `stopped`,
because the ACP pipe that owned them is gone.

The proof boots a real daemon once to create the database, seeds a
`cursor-cli` row `running` with `change_seq` 1, and boots it again. It then
starts work over `operation.invoke` against a fake `cursor-agent acp` that
holds the prompt until the proof releases it.

Pass: the seeded row turns `stopped` with a higher `change_seq`; the new turn's
row is `running` under its title while the prompt is held, then `done` with a
higher number again. It prints `{"passed":3,...}` and exits 0. The evidence is
`cursor-work-session-row.json`. Antigravity uses the same writer and is
covered by its start unit test.
