# Daemon cleanup closes the Codex bridge

Run a proof that starts an OXAP Codex session, such as
[busy backoff](oap-hub-busy-backoff.md):

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/oap-hub-busy-backoff.ts
```

The command must return by itself with `run-status.json` at exit code 0. A proof
that writes a passing result and then stays alive means daemon cleanup left a
listener open. Disabling or deleting the Codex provider does not stop its bridge,
so requests already in flight finish.
