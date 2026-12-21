# Checked Claude Desktop link source on an attached daemon

Use the isolated daemon wrapper from `SKILL.md`.

```bash
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-desktop-checked-link-source.ts
```

The attached peer continually advertises a stale status URL. A plain read must
return only the state. An owner without helper-free Open support must receive no Remote Control request.
Once it advertises support, each follow must send a separate request with the helper disabled.
The first returns the confirmed URL. Insert an open card for the worker with
no link. The second follow has no URL after the owner reports `connecting`.
A third follow gets a temporary owner error and returns a short connection
message. The first automatic retry at one minute hits the same error.
The next retry two minutes later succeeds. A fresh source read reports `on`
without a URL.

Approval recovery runs on the worker's owning daemon. Its link-change event
refreshes cards connected to that daemon. A card on another daemon can keep the
approval reason until a reconnect or another Follow reads the current owner
state.
If replay hits a temporary blocker, the owner can use the existing linked
retry while a paired daemon's link hold is active.

Keep `observed.json` and a zero wrapper exit code. This journey exercises the
source reader and retry scheduler through the real daemon operation router with
a synthetic peer. For the existing publication and card paths, also run
[the links stay off journey](claude-desktop-links-stay-off.md).
