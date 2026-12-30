# Archive a Codex worker's finished approval reviews

Use a Codex executable with local app-server support. The proof seeds
three guardian review histories in a disposable Codex store, then sends
the worker archive through the production adapter and the real app-server.

```sh
env -i PATH="$PATH" NODE_ENV=test CODEX_CLI_PATH=/absolute/codex-executable \
  bun .claude/skills/verify/codex-shared-archive.ts --guardian
```

The first archive attempt injects Codex's active-writer error for the finished
review. The adapter returns `busy` and Codex has already archived the worker.
After that error is lifted, retry archives the finished review. The active
review and a finished review belonging to a different parent stay open. The archive flags
are read from Codex's database. On Unix, the retry also sees a stale review path
backed by a named pipe before the valid review. The worker archive must finish
without a writer opening the pipe. The pipe remains present and the valid review
still archives. No account, approval action, or model is used.

Codex indexes approval reviews as `threads.thread_source = 'guardian_review'`.
The rollout's `session_meta.payload.parent_thread_id` links a review to its
worker. Codex passes the worker's thread ID as the review's internal parent
and serializes it in the session metadata.
([Review setup](https://github.com/openai/codex/blob/7d6f0470dd7213444ea1ce5340c6c2ed62827793/codex-rs/core/src/guardian/review_session_setup.rs#L137-L157),
[session metadata](https://github.com/openai/codex/blob/7d6f0470dd7213444ea1ce5340c6c2ed62827793/codex-rs/protocol/src/protocol.rs#L3600-L3638))
