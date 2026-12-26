# Daemon startup runs every job queue

After changing how the daemon builds its job queues, launch an isolated daemon,
give it the dev-proxy model (SKILL.md, Drive), then run journey 01: `neo.open {}`
and one `neo.message.send`.

After about 25 s, read the run DB with `sqlite3 -readonly`:

- root's `sdk_messages` holds `user`, `assistant` and `result` rows;
- `job_queue` grouped by `queue, status` shows `message_delivery`,
  `mailbox.expire` and `job_queue.cleanup` completed, so the delivery,
  expiry and shared processors all poll.

Queue settings and the failed-startup release are pinned by
`packages/daemon/tests/unit/1-core/core/daemon-app-startup-failure.test.ts`.
