# Shared coding fact reader code

Run this when changing `fact-reader.ts` or the ref, work, ancestry or merge fact
readers. Each runner starts its own isolated daemon with a synthetic `gh`. Run
them one at a time.

```sh
python3 .claude/skills/verify/neo-project-section-db-run.py bun verify
python3 .claude/skills/verify/coding-work-db-run.py bun verify
python3 .claude/skills/verify/coding-ancestry-db-run.py bun verify
python3 .claude/skills/verify/coding-merge-db-run.py bun verify
```

The first reads an issue reference through `neo.project.section`, the others
cover work PR views, deploy ancestry and merge facts. All four must exit 0.
