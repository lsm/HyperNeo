# Neo starts in recorded places

Read shared isolation setup in `../SKILL.md`. This proof boots the real isolated
daemon on an ephemeral loopback port with a fresh synthetic DB and home. It calls
the production `work.start` operation as an internal Neo caller, the same caller
the todo runner uses when a send has to replace its worker. No model, provider,
native app, credential or network is used.

```bash
RUN=$(mktemp -d /private/tmp/hyperneo-start-places-XXXXXX)
mkdir -p "$RUN/home"
env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test \
  HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=error \
  bun .claude/skills/verify/recorded-start-places.ts "$RUN"
```

Each start names an adapter that does not exist, so a start that passes the
place gate stops at `unknown_adapter`. Observe `evidence/recorded-start-places.json`:

- A coding todo whose check names a pull request, with no stored repository,
  passes the place gate in a repository folder.
- A non-coding todo passes the place gate in a folder where a worker was
  recorded starting on this machine.
- A folder nobody named and no worker used is still refused with `invalid_place`.
- A folder the human named in a stored chat message passes the place gate.
- `mainChatReads` is empty: the chat is searched in the database worker.

The script exits 1 if a place is judged wrongly or the main connection reads the chat.
