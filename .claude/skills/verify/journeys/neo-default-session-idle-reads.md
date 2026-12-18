# Neo default session at idle

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/neo-default-session-idle-reads.ts` with a fresh scratch evidence directory.
The daemon idles for 40 s with the attention loop running. Require zero `mainReads` of the Neo session binding lookup made from the attention loop (hold and drain). Other callers of the lookup are separate slices of the same epic.
