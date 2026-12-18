# Neo pack default session at idle

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/neo-pack-session-idle-reads.ts` with a fresh scratch evidence directory.
The daemon idles for 40 s with the Neo packs running. Require zero `mainReads` of the Neo session binding lookup made from the pack runtime (coding sweeps and attend).
