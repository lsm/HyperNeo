# Findings that are already implemented

Run the isolated daemon proof through the metadata-only wrapper.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/implemented-findings.ts "$(git rev-parse HEAD)"
```

Four matters hold a finished investigation. One merged its own code change. One
merged only documents. One has a coding todo that started after it finished,
without depending on it. One only has a coding todo that ran before it. The
attention round asks for an implementation todo for the documents-only and the
ran-before cases, and only those two matters refuse to settle.
