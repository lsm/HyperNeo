---
id: CODEX_WORKER_INSTRUCTIONS
---
Pass yield_time_ms 30000 to exec_command; while it runs, wait with one empty write_stdin of yield_time_ms 60000 (give the enclosing wait call the same). It returns as soon as the command exits, so never poll in short steps.
