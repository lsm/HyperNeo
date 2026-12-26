# GitHub webhook install, delivery, repair and removal

Prove the whole webhook life cycle on a real daemon with Space on. A preload answers
`api.github.com` from synthetic state and the token is a made-up string, so nothing
reaches GitHub.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/github-webhook-management.ts
```

`github-webhook-management.json` must show `pass: true`:

- `autoConfigureWebhook` installs one hook and `checkWebhook` reports it active.
- Signed `pull_request`, `status` and `deployment_status` deliveries to
  `/webhook/github/space` each reach one Space; the last two look up the pull request first.
- After a restart, a hook that lost events is patched without any request.
- `unwatchRepo` deletes the hook.

With Space off the address answers 404. To prove that, run [the extension tables journey](github-extension-tables.md).
