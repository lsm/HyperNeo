# List Cursor CLI turn facts

## Isolated daemon with a synthetic session store

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh /absolute/evidence \
  .claude/skills/verify/cursor-cli-turns.ts
```

Cursor CLI saves each ACP session in `~/.cursor/acp-sessions/<id>/store.db`.
The format is undocumented: a `meta` row holds hex-encoded JSON with
`latestRootBlobId`, and `blobs` holds content-addressed protobuf and JSON blobs.
The root lists chat messages (field 1) and turns (field 8). A turn points at its
user message (text, id, start time in ms) and its steps: reply text with a time,
thinking with start and end, or a tool call with start and end. Cursor drops a
cancelled turn from the store, so every saved turn ended `done`. While a turn
runs, its turn entry is already saved; HyperNeo leaves the last turn out until
the root has no pending message and the last chat message is an assistant reply
without a tool call.

The proof writes two sessions under the proof home and checks over the
operations:

- `work.adapters` lists `turns` for `cursor-cli`.
- `work.turns` returns both finished turns oldest first, with the store's ms
  times, `done`, the user message id as input, and the URL in the first reply.
- The first turn's cursor returns only the second, and `limit: 1` only the first.
- A session still writing its last turn returns only the earlier turn.
- A session with no store and an id that is not a session id are `not_found`.

Anything the reader cannot decode (missing blob, unknown step, bad meta) is
`not_found`, never a guess.

## Attended live check

Needs a signed-in Cursor CLI with saved ACP sessions. It only reads:

```sh
bun .claude/skills/verify/cursor-cli-turns-live.ts --attended SESSION_ID /absolute/evidence
```

It lists the session's finished turns with the real home directory, checks the
times, and pages them one at a time with the cursor. The evidence holds only
ids, times and counts. Compare the count with the prompts that ended
`end_turn`; a prompt that ended `cancelled` must not appear. To see a running
turn stay hidden, read the session while a turn with tool calls runs: it shows
the earlier turns only, then the new one right after `end_turn`.
