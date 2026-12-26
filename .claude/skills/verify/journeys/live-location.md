# Live location

Run `bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/live-location.ts` with a fresh absolute evidence directory.
The isolated daemon pairs a synthetic phone, accepts a fix from a clock 30 seconds ahead and rejects an older one.
Send text, dictation and live voice through the message RPC. Feed each stored input to the root Neo prompt hook and check that only the current human turn gets the fix.
Clear sharing, reject a replay of the same fix and send again. Require exit 0, four turns, three private contexts and zero saved locations in the messages.
