# Neo company flow first use (PR 1)

Read shared setup in `../SKILL.md`. Use a fresh synthetic run directory, the
SDK fixture below. Never use port 8399; no GUI automation is needed.

```bash
bash .claude/skills/verify/neo-goal-cycle-sdk.sh /fresh/absolute/run-dir
```

The SDK fixture captures an ordinary model-facing request. The setup guidance
must be present and the full goal cycle absent from its system prompt. It also
keeps the publication and read plumbing assertions. SDK evidence does not prove
an autonomous model will choose to start a goal; Neo and the human do that real
run after deployment.

Retain SDK prompt evidence and focused test output. Run neo-prompt,
neo-goal-cycle-prompt and goal-session-operations tests.
All runs use NODE_ENV=test, isolated HOME/data/DB, fake gh and loopback models;
no live data, credentials, remote GitHub or auth files are used. Stop only owned
services. The SDK wrapper owns and closes its services in finally. Real standing
outcome creation, a physical second machine and GUI presentation are unverified.
