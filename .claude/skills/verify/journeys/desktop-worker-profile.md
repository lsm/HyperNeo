# The desktop worker starts from its own profile

A todo with `desktopApps` starts a `worker.desktop` session that gets only the
desktop tools and the desktop worker prompt, with Space off or on.

```bash
HYPERNEO_SPACE=off TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/desktop-worker-profile.ts
```

The runner starts an isolated in-process daemon with one loopback custom
endpoint as the only Desktop Control Model. Neo adds the todo, the daemon starts
the worker, and the synthetic model server records the tools and system prompt
it receives.

Pass prints `desktop worker profile PASS tools=<n> spaceTables=<n>`.
`desktop-worker-profile.json` holds the session's tool limits and the tools the
model saw. With `HYPERNEO_SPACE=off` the database has no `space_` table. Run it
again with `HYPERNEO_SPACE=on`; apart from `spaceTables` the file is the same.
