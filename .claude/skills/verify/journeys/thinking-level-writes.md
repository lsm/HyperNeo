# Saved thinking uses one vocabulary

Follow the shared Verify setup. This metadata-only check needs no model or mock port.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/thinking-level-writes.ts
```

The isolated daemon accepts a Settings update containing legacy spellings, including
mixed case and repeated whitespace. The settings reader returns canonical names
for the default, fallback and Desktop Control Models. A fallback that inherits
remains unset. An unsupported level refuses the whole patch.

Retain the wrapper's `observed.json`, `proof.log` and exit status.
