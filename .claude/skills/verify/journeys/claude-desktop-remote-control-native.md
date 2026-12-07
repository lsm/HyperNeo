# Claude Desktop Remote Control native probe

Use disposable sessions in a disposable folder. Adopt a CLI-created target
into Claude Desktop, then send the helper a request through `sendClaudeMessage`
to look up that exact target with `mcp__ccd_session_mgmt__get_session`. Read
the native call and result in the turn that starts at the delivery receipt's
input row. Repeat with a nonexistent ID to capture the native error.

Ask the helper to enable Remote Control on the adopted target before the
target has run a Desktop turn. Capture the native refusal. If Desktop asks
for tool permission, use the one-time approval for that exact disposable target.
An interrupted or denied permission prompt cannot establish a Desktop refusal.

Run a no-op turn in the target and retry the switch. Capture the switch response
and a subsequent native read. An accepted switch can return `connecting` before
`get_session` reports `remoteControlActive: true`. Record whether the native read
names a bridge ID. Toggle the disposable target off and on in Desktop, record the
bridge IDs before and after each transition, and check the new link against the
one Desktop exposes before treating any record field as authoritative.

For a capacity measurement, repeat the activation with other disposable targets
and count simultaneous active local sessions from native `list_sessions` results.
Count active sessions separately from Desktop-owned processes and retained bridge
IDs. Record the highest verified simultaneous count and whether activation at the
boundary was refused. Archive the probe sessions in Desktop when finished.

This slice captures the native transcript shapes in
`packages/daemon/tests/fixtures/claude-remote-control-native/`. The switch turns
started in the Desktop UI and are identified by their input row. The read turns
use the relay delivery receipt. The captures redact identifiers and paths and
omit non-native tool calls and assistant prose.

Use the [isolated quit replay](claude-desktop-wake-recovery.md) to check the
existing HyperNeo behavior at the operation boundary.
