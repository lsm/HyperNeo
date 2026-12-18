# Model routing preferences at idle

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/model-routing-idle-reads.ts` with a fresh scratch evidence directory.
The daemon idles for 40 s beside 5,000 synthetic preference rows. Require zero `mainReads` of the preference table.
