# A Codex start applies the chosen permission level

`work.start` with `permissionMode` on `codex-desktop` maps the level to a Codex
approval policy and sandbox, checks that `thread/start` reports that pair back, and
reports it in the start's `watchHint`. With the worker sandbox on, its permission
profile stays the sandbox and only the approval policy follows the level.

| Level | Approval | Reviewer | Sandbox |
| --- | --- | --- | --- |
| `bypassPermissions` (and omitted) | `never` | — | `danger-full-access` |
| `auto` | `on-request` | `auto_review` | `workspace-write` |
| `acceptEdits` | `on-request` | `user` | `workspace-write` |
| `default` | `on-request` | `user` | `read-only` |

```bash
RUN=$(mktemp -d /private/tmp/hn-codex-perm-XXXXXX)
env -i HOME="$RUN/home" CODEX_HOME="$RUN/home/.codex" NODE_ENV=test \
  PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin" \
  bun .claude/skills/verify/codex-permission-mode.ts "$RUN" "$(command -v codex)"
```

The script runs the real Codex Desktop adapter against the real `codex app-server`
with an empty, logged-out `CODEX_HOME`; `thread/start` needs no login or provider.
It prints one PASS line per level and `failed=0`: Codex reports the mapped approval,
reviewer and sandbox, the start returns that `permissionMode` and pair, and the
opening turn carries the same approval and sandbox policy.

The opening turn goes to a recorder instead of Codex Desktop IPC, so Desktop's own
handling of the turn and of approval prompts is not covered. `$RUN/evidence/`
keeps the `thread/start` requests and answers and the recorded turns.
