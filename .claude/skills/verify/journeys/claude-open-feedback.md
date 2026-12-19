# Open a Claude session while Desktop cannot take over

Run the isolated [wake recovery journey](claude-desktop-wake-recovery.md).
Use its synthetic Desktop and the same `neo.session.follow` call as Open.

When the CLI takes over the worker, check that the Chinese reply says to
tap Open when the turn ends. Leave the helper stopped after import. The
English reply must say it did not start and give a retry time in under ten
seconds. Switch to Chinese and tap again. Expect the remaining wait in
minutes, one total import, no new helper and no relay.
