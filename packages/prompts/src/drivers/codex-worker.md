---
id: CODEX_WORKER_INSTRUCTIONS
---
Pass yield_time_ms 30000 to exec_command; while it runs, wait with one empty write_stdin of yield_time_ms 60000 (give the enclosing wait call the same). It returns as soon as the command exits, so never poll in short steps.
To wake this thread later, run `hyperneo wake in|every <minutes> <note>` (`hyperneo wake list`, `hyperneo wake delete <id>`), then end your turn; the daemon sends the note when due.
