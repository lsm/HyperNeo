# Start, rename and archive an Antigravity Desktop conversation

## Isolated daemon with a fake App

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh /absolute/evidence \
  .claude/skills/verify/antigravity-desktop-manage.ts
```

On macOS, the proof runs a fake App (a local Connect server owned by the proof) and drives the daemon over `operation.invoke`. A test launcher publishes the App's advertisement when the daemon asks it to open in the background. It checks:

- The adapter offers `find`, `start`, `rename`, `send`, `stop`, `status`, `turns` and `archive` with or without an advertisement when a launcher is available. Listing capabilities does not start the App.
- `work.start` reads the App's default model, calls `StartCascade` with the interactive source and the folder's `file://` URI, sets the title, and sends the message with that model in `cascadeConfig`. It returns the new conversation's ref, title, folder and receipt.
- A read and send arriving while the App is closed share one launch. The original read returns the conversation and the send delivers its input.
- `work.rename` and `neo.session.archive` set the `title` and `archived` annotations and confirm them from `GetAllCascadeTrajectories`.
- After the archive, `work.find` leaves the conversation out of open work, lists it as archived with `includeClosed`, and `work.send` is refused with `not_open`.
- Renaming an unknown id is `not_found`. Archive opens a closed App and confirms the annotation.

Repeat with `--missing-app` after the script path. The stale catalog still
offers discovery, but start returns the unsupported control-interface hint.
The launcher and the fake App must receive zero calls.

## Attended live check

Needs Antigravity Desktop open and signed in. The check makes its own throwaway conversation in a temporary folder and deletes it at the end; it never touches existing conversations.

```sh
bun .claude/skills/verify/antigravity-desktop-manage-live.ts --attended /absolute/evidence
```

It checks:

- `start` creates the conversation, discovery finds it in the App catalog, and the first turn ends `done` with a reply.
- A later plain `send` (no model config) also gets a reply.
- `rename` and `archive` are confirmed from the App's own annotations.
- After the archive, find shows the conversation only with closed work included, and a send is refused with `not_open`.

The CSRF token is never printed. The evidence holds ids, titles, statuses and the first 80 characters of each reply.
