# Findings that are already implemented

Run the isolated daemon proof through the metadata-only wrapper.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/implemented-findings.ts "$(git rev-parse HEAD)"
```

Three matters hold a finished investigation. One is checked by a merged PR.
One has a coding todo that started after it finished, without depending on it.
One only has a coding todo that ran before it. The attention round asks for an
implementation todo for the third alone, and only that matter refuses to settle.
