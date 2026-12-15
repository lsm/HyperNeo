# Claude peer receipts in work accounts

Run the [work accounts proof](todo-work-accounts.md) with fresh evidence.
The synthetic Claude Desktop transcript uses a peer message ID that matches
the inbox receipt and a different row UUID. The accounts RPC should count
zero unassigned Claude Desktop turns out of one in the narrow window.
After the todo finishes, its account should include the earlier peer turn
and its continuation with complete usage. Losing the peer ID leaves the
continuation unassigned.
