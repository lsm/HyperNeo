# A worker resumes during a saved wait

Run the [human queue RPC journey](human-queue.md) against a fresh isolated daemon.
Inspect the final eleven snapshots in the saved replies.

1. The worker's last activity predates the saved wait. The step stays in Waiting.
2. New running activity moves that one step to Working. The owner is the worker.
3. When the turn ends, Waiting returns without changing the stored wait.
4. An open decision with a direct task link and no step list replaces that wait.
5. While the decision is open, the linked step carries `owner: worker` and
   `step: working` during a resumed turn. Both fields disappear when it ends.
6. Hold the decision and repeat the turn. Only the held card counts for this
   task throughout. Its linked step shows the same activity transitions.
7. Repeat steps 4–6 with the task listed in the decision’s `todos` array
   and no direct `todoId`. Expect identical activity and counts.

Check the per-matter totals along with the rows. The worker transition must
move exactly one item and the card must include the linked step.
