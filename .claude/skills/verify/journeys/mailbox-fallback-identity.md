# Mailbox fallback identity

Run [mailbox expiry](lane-b-mailbox-expiry-writer.md) unchanged first.
Repeat with a disposable fixture in the same isolated setup. Give the second
expired job entry ID `01ARZ3NDEKTSV4RRFFQ69G5FAV`, omit its `messageUuid`
and skip seeding its user row. Keep the first job's explicit UUID.

Look up the second message through `message.status` using the admission
fixture's expected UUID, `mbox-8eac53b3-f14d-71fe-51a6-3af287b39e99`.
Expect only `{"status":"failed"}`. The explicitly identified job also returns
the TTL reason. The fresh message stays queued. Require two expirations and
one successor, then stop the daemon and remove its temporary data.
