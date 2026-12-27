# Disconnect while stopping an OXAP turn

Use the isolated daemon and browser from [Verify](../SKILL.md) with a disposable
stdio hub and a local adapter fixture. Keep provider credentials out of both
processes. Have the hub acknowledge the subscription and submit, emit a tool
start followed by a text delta, then exit with a nonzero status on the first cancel without replying.

Send a message, wait for the tool row and click Stop generation. Check that
the composer returns to Ready and the daemon logs the hub exit. The hub trace
should show one submit and one cancel with no automatic resubmission.
Check partial text at the iterator boundary. Stopping the chat can suppress
output from the interrupted turn.

For a direct check, omit the tool event and drive the fixture through `createOxapQuery` with
`createOxapQueryHub` and a connected `OxapHubClient`. Count calls to the
subscription's unsubscribe method while forwarding them to the client.
After the first stream event, start `interrupt()` and drain the iterator.
Expect one assistant reply before the iterator throws. Both the iterator and
interrupt report the same exit error. Close the query and check the count
is still one. A disconnected client can release locally without writing an
unsubscribe frame. Close the client in a finally block.
