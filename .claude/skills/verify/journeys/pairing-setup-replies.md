# Setup replies and replay

Run the [first-run setup journey](first-run-setup-link.md) on an unused port.
Check that a bad token returns 401 before the browser receives its one grant.
The cookie must open the WebSocket and allow the browser to rename itself.
Replaying the same token must return 409 while an owner exists and 401 after
reset. Require exit 0 and no failed checks across all three starts.
