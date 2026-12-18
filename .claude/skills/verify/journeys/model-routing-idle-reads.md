# Model routing preferences at idle

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/model-routing-idle-reads.ts` with a fresh scratch evidence directory.
The daemon keeps its job processor running for 40 s, covering the boot sweep that scans held lines, beside 5,000 synthetic preference rows. Require zero `mainReads` of the preference table.
