# Every worker send uses one path

A HyperNeo worker holding two todos gets a question answer. The answer goes
through `work.send`, is recorded under its todo, and the worker's turn reaches
that todo only. Neo's `message.send` stays inside its own project, and a repeated
idempotency key reaches the mailbox once.

Read SKILL.md's shared isolation setup. This helper owns a real test daemon with
a fresh database and home. No provider, model, GUI or port 8399.

```bash
RUN=$(mktemp -d /private/tmp/hn-send-path-XXXXXX)
mkdir -p "$RUN/home"
env -i HOME="$RUN/home" PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin" \
  NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data" \
  bun .claude/skills/verify/send-one-path.ts "$RUN"
```

`other` sent last, which is the shape that went wrong before. A seeded result
ending in `Blocked (needs_human)` must be recorded as `answered`'s report and
left with Neo: `answered` stays `doing` until a card makes it wait, and `other`
and its report stay unchanged. Neo's `work.send` is queued until the worker can
take it, so the helper waits for both sends with one key before counting the
mailbox. The seeded turn also moves the session's activity, as a real turn does: the
daemon re-reads a worker only then. Evidence: `$RUN/evidence/observed.json`.
