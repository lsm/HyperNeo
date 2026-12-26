# Neo peer routes on the web listener

Build the web bundle with Bun 1.5.0. Run these commands from the repository root.
Use a fresh absolute evidence directory and a free loopback port other than 8399.
Point `VERIFY_PEER_BINARY` to the compiled CLI built from the same tree.

```sh
make build
bash .claude/skills/verify/neo-peer-web-server.sh "$PORT" "$EVIDENCE" source
bash .claude/skills/verify/neo-peer-web-server.sh "$PORT" "$EVIDENCE" dev
VERIFY_PEER_BINARY="$BINARY" \
  bash .claude/skills/verify/neo-peer-web-server.sh "$PORT" "$EVIDENCE" embedded
```

Each server must serve the Neo HTML and reject malformed pairing requests,
unknown invitations and anonymous messages. The helper seeds a disposable invite
in the isolated database. A cross-origin claim is refused, the same invite is
accepted from the peer client once, and the resulting credential authenticates a
message without granting access to the owner WebSocket. The authenticated
message is accepted when a Neo recipient is present and returns
`recipient_unavailable` when no recipient is present.

The helper starts the real CLI listeners with `NODE_ENV=test` and fresh homes and
databases. It runs no model and prints only HTTP statuses, the check count and
the daemon exit code. The original source listener fails with a 404 at the
first peer request. For message delivery and human approval of invitations, see
[the peer messaging journey](neo-peer-message.md).
