### Google sign-in from a paired phone

```bash
bash .claude/skills/verify/proof-run.sh /absolute/evidence/google-phone-login \
  .claude/skills/verify/google-phone-login.ts
```

The helper pairs a phone, a relay and an agent device with an isolated daemon, then plays
the phone: it listens on its own loopback port and speaks to the daemon only over
its paired WebSocket. Google is a local fake; no real account is used.

End state:
- With no client saved, a login without one reports `client_not_configured`.
  The phone sends `clientId` and `clientSecret` with the same call.
- The phone starts a login with `callbackPort`. The consent URL redirects to the
  phone's port and always asks which account to use.
- A wrong `state` is refused without an exchange, and the login stays open. The
  right one stores the account. Sending it again, even
  while the first is still running, returns the same result.
- A second account signs in without client details. Both accounts are healthy.
- After both are disconnected, the phone signs in again without client details.
- Closing the sign-in ends that login as cancelled.
- A relay and an agent session are refused both operations, and an agent device
  cannot open the WebSocket. Neo can only read `connectLink`
  from `google.accounts`.
- No token or client secret appears in any reply.

The phone's screens and real Google consent are not covered. In web chat the same
link opens Settings; `MarkdownRenderer.test.tsx` covers it.
