# Release disposable worker output

Use the metadata-only setup in SKILL.md with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/worker-output-ownership.ts
```

Read `worker-output-ownership.json`. Archiving one of two owners keeps both
roots. Todo release archives the last owner and removes idle scratch. An open object file keeps
builds. After closing the file, a source backup protects the folder until moved
to the retained workspace. The next sweep removes builds. Pre-existing and
replaced directories retain their object files after archive and sweep.
