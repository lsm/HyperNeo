# A Codex start applies the chosen permission level

`work.start` with `permissionMode` on `codex-desktop` maps the level to a Codex
approval policy and sandbox, checks that `thread/start` reports that pair back, and
reports it in the start's `watchHint`. With the worker sandbox on, its permission
profile stays the sandbox and only the approval policy follows the level.

| Level | Approval | Reviewer | Sandbox |
| --- | --- | --- | --- |
| `bypassPermissions` (and omitted) | `never` | — | `danger-full-access` |
| `auto` | `on-request` | `auto_review` | `workspace-write`, network on |
| `acceptEdits` | `on-request` | `user` | `workspace-write`, network on |
| `default` | `on-request` | `user` | `read-only` |

```bash
RUN=$(mktemp -d /private/tmp/hn-codex-perm-XXXXXX)
env -i HOME="$RUN/home" CODEX_HOME="$RUN/home/.codex" NODE_ENV=test \
  PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin" \
  bun .claude/skills/verify/codex-permission-mode.ts "$RUN" "$(command -v codex)"
```

The script runs the real Codex Desktop adapter against the real `codex app-server`
with an empty, logged-out `CODEX_HOME`; it needs no login or provider key. A stand-in
for Codex Desktop receives each opening turn and forwards it to a real app-server, so
Codex records the thread's settings from that turn.

It prints two PASS lines per level, two no-Desktop lines, six worker-sandbox lines
and `failed=0`:

- Start: Codex reports the mapped approval, reviewer and sandbox, the start
  returns that `permissionMode` and pair, and the opening turn carries the same
  approval and sandbox policy.
- Follow-up: `queueCodexMessage` with the worker sandbox off reads the thread's
  last `thread_settings_applied` record from its rollout and re-sends that approval,
  reviewer and sandbox. Codex's next record must match: `never` stays full access,
  `auto` stays `workspace-write` with the worker's build, scratch and cache folders
  writable and network on. `acceptEdits` and `default` leave approvals to the user,
  so this app-server follow-up is refused before any call, and their recorded
  sandbox stays `workspace-write` or `read-only`.
- No Desktop: with the stand-in reporting Desktop IPC absent, `acceptEdits` and
  `default` are refused, because nothing on the daemon's connection would answer
  their approval requests.
- Worker sandbox on: `auto`, `acceptEdits` and `default` start in a prepared
  folder; Codex confirms the `hyperneo-worker` profile with the level's approval
  and reviewer.
- Worker sandbox on, thread unprepared: a further follow-up to the earlier
  `auto` thread still re-sends its recorded settings, so Codex keeps
  `workspace-write` with the worker folders; `acceptEdits` and `default` are refused
  again and keep their recorded sandbox.

Desktop IPC itself and approval prompts in the Codex app are not covered.
`$RUN/evidence/` keeps the `thread/start` requests and answers, the opening turns
and the follow-up app-server calls.
