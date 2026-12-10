# Cursor CLI discovery

Run the real daemon with an isolated home using the shared proof wrapper and
pinned Bun. Give each run a new evidence directory and a free loopback port.

```bash
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh /absolute/fixture-evidence \
  .claude/skills/verify/cursor-discovery.ts 9387 fixture -
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh /absolute/signed-out-evidence \
  .claude/skills/verify/cursor-discovery.ts 9388 signed-out /absolute/path/to/cursor-agent
```

The fixture must expose `find`, return two distinct sessions across
pages, find the second-page session by title and exact ID, and report a
repeated cursor as unavailable. The fixture honors the result limit after
filtering. The installed
CLI must report that sign-in is required through `work.find` with the empty
home. Both paths use `operation.invoke` and leave the human's daemon and account
untouched. The fixture verifies the session result contract. Signed-in session
listing and native desktop sessions require a separate attended check.

Archive the first fixture session through `neo.session.archive`. The open
listing should skip it before applying the limit, the closed listing should
show it as archived even after a daemon restart, and `neo.session.unarchive`
should restore it. The activity feed should report each archive state change
with the recorded title, turn status and last activity time intact. Repeated
archive and restore requests should report no change. The ACP fixture refuses
every native method outside initialization and listing, so any native
mutation makes this journey fail.

Repeat with `long-archive` in place of `fixture`. Archive eleven sessions
that appear one per ACP page. The default listing should still return the
open session on the twelfth page without marking Cursor unavailable.
