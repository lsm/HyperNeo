# OXAP Copilot chats, one adapter per model

Follow the shared isolation and pinned Bun in `../SKILL.md`. Download the
pinned OXAP release archive for the host, check it against the release's
`SHA256SUMS.txt`, extract `oxap`, and compute the extracted binary's SHA-256.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/oxap-copilot-chat.ts /absolute/oxap RELEASE-NAME SHA256
```

The fixture runs the published hub with `oxap-copilot-acp-peer.py`, a local
ACP agent standing in for the Copilot CLI. It answers `--help` like `copilot`,
records its argv and working directory under `COPILOT_HOME`, and returns an
ACP session ID containing a slash, a space and non-ASCII text. The Copilot
provider serves its static catalog offline.

Settings refuses a missing file and an executable that is not the Copilot CLI,
then saves the peer. The hub first starts while Copilot is signed out and
serves no Copilot adapters. When the catalog appears, the next hub read
restarts it once with one adapter per model. Two chats on different catalog models in different
workspaces each reply with their own model. The served config holds one
`anthropic-copilot:<model>` ACP entry per catalog model with
`['--acp', '--model=<id>']`. Each chat's peer started in its own workspace.
The daemon saves the exact native ID from the canonical `acp://sessions/`
link, and a model switch is refused with the Copilot fixed-model message.
After a daemon restart, a follow-up reopens the same native session on the
same model.

Creation stores a Copilot alias as the exact catalog ID and refuses a model
the catalog does not list. A model that joins the catalog after the hub has
loaded its set is refused at creation, and a chat moved onto it is refused at
open, both without restarting the hub or launching the peer. After a daemon
restart that model loads and the same chat replies on it. A chat created right after
that restart, before the model catalog reloads, is accepted and replies.

This journey does not run the real Copilot CLI or reach GitHub; see
`oxap-copilot-live.md`.
