# OXAP upgrade keeps existing chats

Use this when the pinned OXAP release changes. It sends live prompts through
the signed-in Codex and Copilot accounts. Follow the shared isolation and
pinned Bun in `../SKILL.md`. Supply the previous and the new release binaries,
each extracted from its published archive and checked against its
`SHA256SUMS.txt`.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/oxap-upgrade-resume.sh \
  /absolute/fresh/evidence-directory OLD-REF /absolute/old/oxap /absolute/new/oxap \
  COPILOT-MODEL "$HOME"
```

`OLD-REF` is the commit that pinned the previous release, usually `origin/dev`
before the pin change merges. The script exports it with `git archive` and runs
the first phase from that tree, so the old daemon writes the database and hub
history. The second phase runs the checked-out tree on the same data.

The daemon, its data and its `gh` stub stay isolated, and the hub gets a
disposable `HOME`. Wrappers give only the CLIs the signed-in home: Codex with
`CODEX_HOME` cleared, Copilot with a fresh `COPILOT_HOME` holding a copy of
`~/.copilot/config.json` and the real `PATH`, because Copilot signs in through
`gh auth token`. Pick COPILOT-MODEL from the account's ACP list;
`claude-haiku-4.5` is cheap.

Phase `before`: a Codex and a Copilot chat each remember a marker and reply.
Phase `after`: the hub `HOME` holds only `.oapx/`. The first follow-up must fail
with oxap's full legacy-state line, and `.oapx/` must be unchanged with no
`.oxap/` created. The proof then moves it as a user would and retries without
restarting the daemon. Both old chats recall their markers on the same native
session, the pin upgrades from the local release, and a new Codex and a new
Copilot chat each reply. `upgrade-before.json` and `upgrade-after.json` hold
the replies and IDs; `oap/` keeps the hub config and history.
