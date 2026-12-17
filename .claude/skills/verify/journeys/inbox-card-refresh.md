# Inbox card refresh feedback

Use the isolated daemon and paired browser setup from `neo-inbox-perf.ts`.
Seed two matters with open choices. Open Inbox and wait for both cards.
Record trusted pointer downs, clicks, browser logs and question requests.

1. Advance one matter's update time and emit `neo.changed`. Delay its next
   `neo.matter.read` on the browser WebSocket. Capture the retained card.
   Only that card should say “Refreshing this card…”.
2. Press each disabled choice and Hold by screen position. Expect pointer
   downs, zero clicks, no inbox handler logs and no answer or hold requests.
3. Fail the read. The error and Retry replace the status. Click Retry and
   hold the next read to see the status again. Release it and check that the
   status clears, controls work and no presses replay.
4. Answer once and hold the second card. Expect one `hyperneo:web:inbox` log
   and one matching request per action. Confirm both changes persisted.

Capture before and after views for single and multiple choice, yes/no,
reply, held, working and waiting cards. Check that unsent selections survive.
