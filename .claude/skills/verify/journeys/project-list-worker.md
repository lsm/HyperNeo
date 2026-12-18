# List local folders alongside remote work

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/project-list-worker.ts` with a fresh scratch output directory.

The local caller lists projects with 20,000 remote aliases. Archive should show only its local folder, a session and unknown work. Empty should follow with no folders and neither flag. Check `listMs` and zero `mainReads` in the proof log.
