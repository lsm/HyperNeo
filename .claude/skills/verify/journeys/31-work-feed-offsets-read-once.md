### Work-feed offset snapshots (journey 31)

The gateway reads offsets for the current feed root once per poll. The poll
reuses that snapshot through pruning, change detection and chunk ingestion.
Later polls see committed checkpoints, including resets for surviving Claude
transcripts after their siblings are pruned.

Run [Work-feed indexing on the DB gateway](work-feed-writer.md) for the daemon
proof. It exercises repeated polls, an interrupted checkpoint and pruning while
verifying that the main connection issues no feed-offset SQL.
