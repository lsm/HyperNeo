# Stop an Antigravity Desktop turn

## Isolated daemon with a fake App

Run the isolated daemon with pinned Bun and a fresh evidence directory:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh /absolute/evidence \
  .claude/skills/verify/antigravity-desktop-stop.ts
```

The proof sets up a synthetic catalog and a fake App: a local Connect server that the proof process owns, with a conversation that is `CASCADE_RUN_STATUS_RUNNING` and has a `GENERATING` planner reply. It checks:

- `work.adapters` lists `antigravity-desktop` with `find` only while no advertisement exists, and `work.stop` is refused.
- With the advertisement present, the adapter offers `find`, `send`, `stop`, `status` and `turns`. `work.stop` then sends one `CancelCascadeInvocation` with the CSRF token and reports `stopped: true` once the named reply reads `CANCELED` and the conversation is `IDLE`.
- A second stop on the now idle conversation is `unreachable` with `notSent`, and no second cancel is sent.
- An unknown id is `not_found`.
- Removing the advertisement drops all but `find` again.

## Attended live check

This check needs Antigravity Desktop open and signed in, plus a disposable conversation you created for it:

```sh
bun .claude/skills/verify/antigravity-desktop-stop-live.ts --attended CONVERSATION_ID /absolute/evidence
```

It drives the running App through the adapter with the real home directory. It checks:

- A stop on the idle conversation cancels nothing and is `unreachable` with `notSent`.
- It sends a long message, waits for the planner reply to be `GENERATING`, then stops it: `stopped: true`, and the reply reads `CANCELED`.
- A second stop is refused the same way as the first.

The CSRF token is never printed. The evidence holds only step types, statuses and the first 80 characters of each step.
