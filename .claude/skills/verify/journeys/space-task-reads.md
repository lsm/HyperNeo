# Read tasks in the Space overview and list

Run `HYPERNEO_SPACE=on bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/space-task-reads.ts` with a fresh scratch evidence directory.

The overview should show the completed and open tasks and count 20,000 archived tasks. The list should show only the open task and keep the other Space empty. Compare `elapsedMs` for both calls together and require zero `mainTaskReads`.
