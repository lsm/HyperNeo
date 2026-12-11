# The human archives a linked chat from its menu

A todo row whose worker has a linked chat shows "Archive chat" ("归档对话") in
its ⋯ menu, including on finished rows. On a phone, the long-press menu of a
Neo message that carries a linked session shows the same item. Both ask for
confirmation, then call `neo.session.archive` as the human and show the result
or the daemon's refusal as a toast. Rows and messages without a linked session
get no entry.

Remote Control that stays "on" in a Claude Desktop record, for example after an
archive from the Claude phone app, does not stop the human. Neo still gets
`remote_control_on`, and every other check still applies to both: no archive
while a turn runs or waits, and a folder with unsaved or unpushed work is kept.

## Live check against Claude Desktop

Run on a Mac with Claude Desktop open and one free session slot:

```bash
bun .claude/skills/verify/claude-desktop-human-archive-live.ts /absolute/fresh/directory
```

It opens a disposable session, runs one turn there, and turns Remote Control
on through the helper. It then archives through the production Claude Desktop
adapter twice. Pass means:

- `remote control on "on"`;
- `archive as Neo` returns `remote_control_on`;
- `archive as the human` returns `{"ok":true,"value":{"archived":true}}`;
- the final `pass` line.

Any permission prompt fails the run. The last line lists the test session;
delete it in Desktop and remove the directory.

## Web

Unit coverage lives in `NeoAskTodos.controls.test.tsx` and
`NeoMessageMenu.test.tsx`. For screenshots, seed a todo bound to a worker as in
[desktop-control-toggle](desktop-control-toggle.md), open its ⋯ menu at 1280px
and at 390px with touch, and capture the menu and the confirmation.
