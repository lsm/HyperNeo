# Cursor Desktop discovery

Use the isolated daemon with pinned Bun and a fresh evidence directory:

```bash
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh /absolute/evidence \
  .claude/skills/verify/cursor-desktop-find.ts 9389 -
```

The final argument can be a file containing just the `composerHeaders` table
DDL from a fresh Cursor profile. The proof writes synthetic session rows to
its own database and never modifies the source profile.

The public adapter catalog appears as soon as the desktop index is present, and
the first history read after that already recognizes its sessions.
Find should show local sessions by title and workspace and include archived
sessions only on request. It must honor the result limit and still find a
session by exact ID. Remote sessions and subagents must stay out of the
result. A live WAL must remain unchanged. This proof checks discovery without
an account. Creating or controlling a signed-in session needs an attended run.

The fixture combines an encoded URI path with a marshalled URI path for the
same folder. Both must report the native folder, retaining spaces, a hash,
Unicode and literal percent escapes. The folder filter and text search must
match the native path before applying the result limit.

The proof then changes the fixture schema. The Cursor read must report the
schema error while a queued HyperNeo SDK read still completes.

The proof also puts a transcript in the local Cursor project store. Read the
two newest messages through `work.read`, then use the cursor to read the first
two. The tool event should not appear. A catalog entry with no saved transcript
reports unavailable, and the subagent transcript must stay out of the result.
Neither the transcript nor the open catalog WAL should change.

The Windows path cases in `cursor-desktop-discovery.test.ts` check that an
explicit `APPDATA` takes precedence and that a missing value falls back to the
user's roaming profile. They also cover encoded drive letters and native path
separators.
