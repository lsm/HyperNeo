# Check the paused Locked Use reply

Use the embedded host in `packages/desktop/tests/worker-drivers.py` with the
fixture driver built with `--cfg test`. Report signed desktop evidence
separately.

1. Start a host, hold Locked Use, then stop the host with SIGTERM so it exits
   cleanly. Relaunch it with `FIXTURE_LOCKED_LAUNCH=1` so the Mac reads as
   locked at startup, one second after the owner used it. A Mac left alone for a
   minute starts ready.
2. Dispatch a worker call on the locked Mac. Expect `decision: refused`,
   `reason: locked_use_paused` and a text content item saying Locked Use is
   paused for 1 more minute after HyperNeo Desktop restarted, with no unlock
   needed. The setup window must not open.
3. Repeat after a forced exit (SIGKILL). The relaunch must still return
   `screen_locked`, now with text telling the worker to call once more and
   then report it so the human unlocks the Mac.
4. Parse both replies with the daemon's `DesktopDispatchReply` schema and
   confirm `content` survives, so the worker sees the same text.

`test_sigterm_waits_for_guardian_before_replacement` and
`test_forced_exit_leaves_both_startup_causes` cover steps 1 to 3.
