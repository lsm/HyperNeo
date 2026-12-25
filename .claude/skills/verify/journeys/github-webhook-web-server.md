# GitHub webhooks through the web UI server

The daemon's own server and the three CLI servers that serve the web UI keep separate
route tables. Prove a signed webhook through the CLI servers, as GitHub meets them. The
proof starts an isolated server with Space on, watches a synthetic repository with a
secret, posts one signed `pull_request` webhook and reads the event from the isolated DB.

Build the web UI first, then run from the worktree root with fresh evidence folders:

```bash
(cd packages/web && bun run build)
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/github-webhook-web-server.ts
```

`main.ts` in test mode is `prod-server.ts`. For the compiled binary's server, generate the
embedded assets and pick its entry; restore the generated files afterwards:

```bash
bun run scripts/generate-embedded-assets.ts
bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-embedded .claude/skills/verify/github-webhook-web-server.ts packages/cli/prod-entry.ts
```

For the development server, keep `NODE_ENV=test` and pass its entry:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-dev \
  .claude/skills/verify/github-webhook-web-server.ts \
  .claude/skills/verify/github-webhook-dev-server-entry.ts
```

A pass answers `200` with `spaces: 1` and stores one event. `404`, or `200` with HTML,
means the server lost the route.
