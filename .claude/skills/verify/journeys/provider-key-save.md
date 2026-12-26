# Save a checked provider key

Run the [isolated discovery journey](provider-key-check.md) with synthetic provider responses.
Inspect the ten entries in `provider-key-save.json` for `providers.create` and `providers.update`.
Send `checkKey: true` alongside `params` and `credentials`. Each call must send the candidate once.

- HTTP 401 and 403 return `{ success: false, keyCheck: 'refused' }`.
- Timeout and HTTP 500 return `{ success: false, keyCheck: 'unknown' }`.
- Both failures leave the provider list, stored credential and recorded failure unchanged.
- Acceptance returns `success: true`, `keyCheck: 'accepted'` and the provider. The new key is stored and the failure clears.

Between the two sets, full settings replaces the key without the option. Expect no probe and no
`keyCheck` field in its reply. No reply may expose the candidate.
