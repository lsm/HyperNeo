# Codex cleanup under contention

Run the desktop proof in [archive metadata](codex-archive-metadata.md).
It locks synthetic Codex state while cleanup checks for an open session.
The daemon timer should release the lock in about 300 ms, before the
one-second threshold. Require the open session to keep its checkout,
the unreadable state to prevent removal and the proof to exit zero.
