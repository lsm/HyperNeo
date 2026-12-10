# Read an Antigravity Desktop conversation

## Isolated daemon with a fake App

Run the isolated daemon with pinned Bun and a fresh evidence directory:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh /absolute/evidence \
  .claude/skills/verify/antigravity-desktop-history.ts
```

The proof sets up a synthetic catalog, a live advertisement and a fake App that serves a step list with system, tool and error steps between the user inputs and planner replies. It reads the conversation through `work.read` and checks:

- The latest page holds only the user inputs and replies, in step order, as `agd:1` to `agd:4`, and every App call carries the CSRF token.
- A window around `agd:3` is `incomplete`, and its cursor returns the earlier message with `complete`.
- A session id the catalog does not list is `not_found` and makes no App call.
- `work.turns` lists the two finished turns oldest first: the first carries the sent client id as its input and the URL in its reply, and its cursor returns only the second.
- `work.status` reports `done` with the last reply. A receipt whose client id a step carries is `observed` with that turn's reply; any other receipt is `pending`.
- With the advertisement removed, the conversation reads as `reply_unavailable`, and `work.status` reports that the control interface is unavailable when the test launcher fails.
- Immediate operations after a failed launch share one launch attempt. A fresh advertisement lets the next read succeed immediately.
- A fixture remote transport observes the default deadline for ordinary reads and the longer deadline only for reads with the Antigravity Desktop adapter.

## Attended live check

This check needs Antigravity Desktop open with a conversation it lists. It only reads:

```sh
bun .claude/skills/verify/antigravity-desktop-history-live.ts --attended CONVERSATION_ID /absolute/evidence
```

It reads the conversation through the adapter with the real home directory and compares the page to the App's own step list: same roles and text, in step order, then a window around the last message. A session id the catalog does not list reads as `null`. It then lists the finished turns, checks their times, pages them one at a time with the cursor, and reads `status` with a receipt it never sent: `pending`, one turn end per finished turn, and a last reply the App's step list holds. The evidence holds only ids, roles, states, times, counts and text lengths.
