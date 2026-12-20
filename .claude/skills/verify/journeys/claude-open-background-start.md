# Open a stopped Claude Desktop session as a background process

Live check against the real `claude` CLI; no daemon or Desktop helper is
involved. Use it when the background start in
`packages/daemon/src/lib/drivers/claude-background-start.ts` changes.

Create a throwaway session in a scratch folder with `claude -p "Reply only: ok"
--output-format json` and note its `session_id`. Call `startInBackground` with
a record for that session (its folder as `cwd`) and deps built from the real
`spawnProcess`, `sharedLiveSessions` and `readClaudeRunningLink` over
`~/.claude/sessions`.

Expect `{ state: 'on', url: 'https://claude.ai/code/session_…' }` within a few
seconds and `claude agents --json --all` to list the session as `background`.
Stop it with `claude stop <id>`, wait a few seconds and call again: expect the
same session resumed without flags (no new id) and a link. Stop it and call
again at once: expect a `busy` refusal and no copy left in `claude agents`.

Remove every throwaway session with `claude stop` and `claude rm` afterwards.
A phone opening the link needs the live daemon; record it separately.
