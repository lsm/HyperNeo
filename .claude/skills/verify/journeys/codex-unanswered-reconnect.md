# Codex unanswered reconnects beside a healthy thread

Use the metadata-only isolated daemon wrapper from SKILL.md with no provider or model.

```sh
bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/codex-unanswered-reconnect.ts
```

The synthetic app-server answers one thread's resume and closes the other without
answering. Four unanswered attempts must be spaced by at least one, two and four
seconds despite the healthy responses. Both rollouts then finish; the next
loaded-list resync must resume neither. Cleanup must stop reconnects.
Evidence records traffic, reconnect gaps and request counts. The unit regression
also covers the sixty-second delay cap and reset after all resumes answer.
This proves the daemon observer path, without measuring live CPU use or desktop UI.
