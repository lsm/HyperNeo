# A stopped Desktop helper keeps its session ID

Run the isolated [wake recovery command](claude-desktop-wake-recovery.md).
The fixture starts with an existing helper. After a refused wake, the next Follow
uses the same helper and returns a link.

Stop that helper and request archive through the daemon. Expect a not_delivered
result and an open worker. Follow tries to reopen the saved helper ID. When
Desktop leaves it stopped, Follow reports that it needs to be opened in Desktop.
Expect one reopen, zero new helpers and zero archive relays.
