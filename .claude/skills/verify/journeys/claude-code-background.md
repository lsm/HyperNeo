# Start, stop and archive Claude Code background sessions

## Isolated daemon with a fake CLI

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/claude-code-background.ts
```

The proof puts a fake `claude` on the daemon's `PATH` that answers `--bg`,
`agents --json --all`, `stop` and `rm` like Claude Code 2.1.x and logs every call
to `claude.log`. Through the operations it checks:

- `work.adapters` lists `start`, `stop` and `archive` for `claude-code`.
- `work.start` runs `claude --bg -n <title> --remote-control <title> --model … --effort … -- <message>`
  in the requested folder and returns the full session id, not the short id.
- `work.stop` runs `claude stop <short id>`; a second stop is `stopped: false`
  and does not run the CLI again.
- `neo.session.archive` archives the fixture transcript through the Agent SDK
  and verifies its marker and original bytes. The CLI job is removed and
  `work.stop` returns `unsupported`.

Evidence is `claude-code-background.json`, `claude.log` and `proof.log`.

## Attended live check

Needs a signed-in Claude Code CLI and a folder it already trusts (`claude --bg`
refuses untrusted folders). It starts one short `haiku` session, stops it and
removes it:

```sh
bun .claude/skills/verify/claude-code-background-live.ts --attended /trusted/folder /absolute/evidence
```

It checks that `claude agents --json --all` lists the session after start,
shows it `stopped` after stop and no longer lists it after archive.
