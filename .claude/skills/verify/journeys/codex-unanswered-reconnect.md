# Codex unanswered reconnects

Run the metadata-only isolated daemon wrapper from SKILL.md with no provider or
model. The synthetic app-server closes each resume without answering it.

```sh
bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/codex-unanswered-reconnect.ts
```

The daemon must space four unanswered resumes by at least one, two and four
seconds. The fixture then records a completed rollout; the next loaded-list
resync must leave that finished thread alone. Cleanup must stop reconnects.
The evidence JSON records traffic, reconnect gaps and request counts.
The unit regression covers the sixty-second delay cap and repeated reconciliation
of a terminal turn. This journey proves the daemon observer behavior; it does
not measure live CPU use or exercise the desktop UI.
