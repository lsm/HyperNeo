# A command worker stages a human question with `hyperneo send --question`

Run from the repo root with the shared isolation setup in `../SKILL.md`.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/worker-question-cli.ts
```

The helper starts an isolated daemon with one doing todo whose doer is a Claude
Desktop session and drives the real `packages/cli/main.ts` through the daemon's
session socket. It checks that an overlong title and a single option are refused
before reaching the daemon, that `hyperneo send --question '<json>'` stages a
question report on the todo, and that `--kind blocked --question '<json>'`
stages a blocker question. No model turn runs. Keep `observed.json`, `proof.log`
and the wrapper exit status.
