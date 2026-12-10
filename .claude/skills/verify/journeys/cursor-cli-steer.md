# Steer active Cursor CLI work

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh /absolute/evidence \
  .claude/skills/verify/cursor-steer.ts 9391
```

Cursor CLI steer is best effort: it interrupts and sends. Over ACP, a
`session/prompt` sent while a turn runs makes Cursor end the running prompt
with `stopReason: "cancelled"` and then run the new prompt. Nothing is held
for later, so Cursor CLI has no queue.

The proof runs a real daemon over `operation.invoke` against a fake
`cursor-agent acp` that behaves like cursor-agent 2026.11.22: the first
prompt's buffered text arrives, then its `cancelled` response, then the new
reply. Verify the following:

- `work.adapters` lists `steer` for `cursor-cli` with `steerBehavior:
  best_effort`, and no `queue`; `unsupportedCapabilities.queue` says why.
- `work.send` with `mode: steer` sends a second `session/prompt` on the same
  connection, with no `session/cancel` and no new `cursor-agent` process.
- HyperNeo stays `running` until the new prompt ends. The steer receipt is
  observed with the new instruction and only its reply; text from the
  interrupted turn is dropped.
- A steer for an unrelated session, or after the turn ended, is refused with
  `not_open` before anything is sent.

The evidence is `cursor-acp.jsonl`, the ACP frames the fake CLI received, and
`cursor-steer.json`.

For an attended check against a signed-in Cursor CLI, run
`bun .claude/skills/verify/cursor-steer-live.ts /tmp/<empty folder>`. It asks
for a long count, sends a short steer after a few chunks, and prints every
frame with its time. Expect the remaining first-turn chunks, then
`stopReason: "cancelled"` for the first prompt, then the steer's reply and
`end_turn`. The run leaves a session under `~/.cursor/acp-sessions/<id>`;
delete that folder afterwards.
