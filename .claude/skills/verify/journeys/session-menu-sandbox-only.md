# The chat menu after coordinator mode was removed

Build the web at the checked-out head, then run:

```bash
VERIFY_BROWSER=<installed-chromium> VERIFY_PLAYWRIGHT=<playwright-package-path> \
VERIFY_MOCK_PORT=19347 VERIFY_KEEP_RUN=1 \
  bash .claude/skills/verify/with-run.sh bash .claude/skills/verify/session-menu-sandbox-only.sh 19346
```

The run saves `coordinatorMode: true` on a synthetic chat and in global settings,
as an older version did, and restarts the daemon on that database. The chat's `+`
menu must list Sandbox Mode, Tools and Attach image only, and Sandbox Mode must
still save on and off. One mock turn must finish without the Coordinator, Coder,
Verifier or VCS agents. `session.coordinator.switch` must be refused, and the
saved value must stay in the chat's row untouched. Inspect both screenshots.

`VERIFY_PHASE=before` records the same receipt from a build that still has the
mode, without the assertions.
