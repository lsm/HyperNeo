# List Antigravity CLI turn facts

## Isolated daemon with a synthetic step store

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh /absolute/evidence \
  .claude/skills/verify/antigravity-cli-turns.ts
```

The proof writes one conversation into the CLI's per-conversation step store
(`~/.gemini/antigravity-cli/conversations/<id>.db`, `steps` table, protobuf
steps) under the proof home. It holds a system step, a finished turn with a
client id and a URL, a turn with an error step and a cancelled reply, and a turn
still running. Through the operations it checks:

- `work.adapters` lists `turns` for `antigravity-cli`.
- `work.turns` returns the two finished turns oldest first, with the store's
  start and end times, `done` and `stopped`, the client id as the first turn's
  input and the URL in its reply. The running turn is left out.
- The first turn's cursor returns only the second, and `limit: 1` only the first.
- A conversation with no saved steps and an id that is not a conversation id are
  both `not_found`.

## Attended live check

Needs a signed-in Antigravity CLI with saved conversations. It only reads:

```sh
bun .claude/skills/verify/antigravity-cli-turns-live.ts --attended CONVERSATION_ID /absolute/evidence
```

It lists the conversation's finished turns through the adapter with the real
home directory, checks that every turn has a start and end time and ended
`done` or `stopped`, and pages them one at a time with the cursor. The evidence
holds only ids, states, times and counts. Compare the turn count with the user
and agent messages that `agy acp` replays for the same conversation.
