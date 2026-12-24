# Open a Claude session from any device

```bash
bun run --cwd packages/web build
TMPDIR=/private/tmp NODE_PATH=<playwright node_modules> VERIFY_BROWSER=<chrome binary> \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/open-anywhere.ts
```

One isolated daemon holds a copied Claude login token, as a real one does. Its `claude` is a stand-in
that, like the real one, refuses Remote Control when that token is in its environment. Five viewers
click Open on three kinds of session: the desktop app and a browser on the daemon's computer, both
again on another computer, and a phone. The sessions are stopped, in the middle of a worker turn the
daemon started, or running in a terminal.

On the same computer each of two clicks must hand over `claude://claude.ai/epitaxy/<id>` and start nothing.
Elsewhere a stopped or working session must open its own Remote Control page, without ending the turn,
and a terminal session must say why it cannot instead of staying on Connecting. No click may take 20 seconds.

A Codex session has only a local link. Opened under the computer's network name, the page must not call
the computer it runs on another one, and must name it to a viewer elsewhere.

The stand-in proves HyperNeo's side only. Check the real CLI with [a worker turn](claude-worker-turn-live.md) and
[the background start](claude-open-background-start.md), and a real phone separately.
