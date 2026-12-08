# Neo holds attention events for the round

Use shared isolation and cleanup in `../SKILL.md`. This journey boots a fresh
synthetic daemon on a free loopback port with a manual Neo session marked busy.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-attention-entry.ts
```

Raise events through the production Neo service. The legacy attach and timer
each release their old notes. Progress and record lines stay held, identical
events do not add a line, and a newer progress report replaces its earlier
pending version. A P4-only turn settlement leaves one line pending and creates
no message. A later P1 worker fault starts a round while Neo is busy and takes
the P2 and P4 lines with it. A P3 line about the same todo waits for the next
round, triggered here by the main session's idle signal.

Compare the deferred message from the authenticated session messages RPC with
the rendered round in `neo-attention-entry.json`. The journey closes the
socket and stops the daemon without a model or browser.

The mixed-priority budget check raises two long progress lines and a P1.
The first round stays within 4 KiB and shows one progress line. The next turn
settlement delivers the other line exactly once.

A todo decision notice and a subsequent urgent worker report for that todo
both reach Neo. The report does not replace the independent decision notice.

Two observed turns arrive out of order. The round shows only the newer
worker report and uses that turn's timestamp.

A held P3 blocker sent at its first and last ladder rungs shows one prior
delivery at the last rung. The skipped rung contributes no tell.
