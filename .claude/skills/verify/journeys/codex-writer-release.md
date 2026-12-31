# HyperNeo lets the Codex app open a conversation

A Codex server that has a conversation loaded holds its writer lock, and the
Codex app's own server is then refused with "already has an active writer".
HyperNeo must not reload a conversation Codex has unloaded, and when it loads one
only to read its state it must let go right away.

Pass an absolute Codex executable. The proof needs a short temporary folder,
because it listens on a unix socket inside it.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory \
  .claude/skills/verify/codex-writer-release.ts /absolute/codex-executable
```

It runs a real shared Codex server, the HyperNeo daemon and a second Codex server
that stands in for the app, with a stub model and no credentials. Expect six
`PASS` lines and `failed=0`:

- after a turn ends and Codex unloads the conversation, nothing loads it again;
- the app then opens it;
- while the app runs a turn, `work.status` stays `busy` and never reports it ended;
- after the shared server is killed mid-turn and everything restarts,
  `work.status` settles the cut-off turn, which needs one load;
- the app opens the conversation within five seconds of that check, although the
  shared server's own release delay is 60 seconds.

Before the fix HyperNeo resumed the conversation on the unload event itself, so
the first two checks fail. `codex-writer-release.json` has the timed events.
