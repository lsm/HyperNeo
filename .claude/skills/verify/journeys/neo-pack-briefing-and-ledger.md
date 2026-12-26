# Neo pack briefings and coding ledger after a code-only change

Use shared isolation and `proof-run.sh` in `../SKILL.md`. No model, GitHub or
credentials are used. Run each proof on the base commit and on the change, with
a separate evidence directory for every run.

```bash
for proof in neo-pack-briefing-text delegation-pack coding-ledger-slim; do
  bash .claude/skills/verify/proof-run.sh "/absolute/fresh/evidence-$proof" \
    ".claude/skills/verify/$proof.ts" verify
done
```

`neo-pack-briefing-text` reads the computer-use and delegation instructions
through `neo.pack.read` on a real daemon. The `.txt` files must be identical on
both commits. `delegation-pack` covers the text sent to a worker, and
`coding-ledger-slim` covers which pull requests are read again and what the
snapshot shows. Every `run-status.json` must have `exitCode` 0.
