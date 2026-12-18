# Space audit pages

Run `bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/audit-list.ts` with a fresh absolute evidence directory.
The isolated daemon lists audit entries through the operations endpoint over 20,001 synthetic rows. Confirm the other Space is excluded, the session page ends at its last row, and the task filter wins when both filters are present. Require exit 0 and zero main-thread audit reads.
