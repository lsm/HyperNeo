# Archive skips a saved helper whose folder is gone

Read-only check against the real Claude Desktop records. Use it when the saved
helper choice for archive changes.

```bash
bun .claude/skills/verify/claude-archive-folderless-helper.ts [sessionsDir]
```

The script runs `runClaudeHelperArchive` with the real records and live
sessions, but with a no-op spawn and a recording `startSession`, so Desktop is
never touched.

Expect `starts=0` and `helperCreates=1` when the newest unarchived helper
record points at a folder that no longer exists: archive makes a new helper
instead of asking the starter to start one Desktop refuses with "cwd is gone".
Before the fix it printed `starts=1` and the id of that helper.
