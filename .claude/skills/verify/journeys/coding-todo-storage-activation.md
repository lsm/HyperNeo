# Activate coding todo repository storage

Follow SKILL.md's pinned runtime, resource guard and disposable wrapper:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/coding-todo-storage-activation.ts
```

The previous Build journey is superseded: current runtime constructors uniformly
use the pack adapter. The shared schema extension must prepare storage before
any reader, including fresh gateway repositories. No reader performs preparation.

Seed only synthetic rows, never a copy of real data, without the pack table. Boot
the actual daemon over that fixture. It must create the pack storage before the
first read; historical rows without a pack fact, with or without siblings, retain the
ask fallback without invented pack records. Public MCP additions write only the
pack fact; new drafts inherit one distinct sibling repository, never guess from
multiple repositories, and an own place never inherits (unit matrix).

Drive actual add/edit and Work-card RPCs plus independent registered reader,
planner, settlement, session and runner commands. Their repo values must agree.
Watch inventory must follow the canonical fact.
A late pack failure must roll back public add, ask timestamp and notifications.
Hold a WAL lock against the registered add-writer command: no receipt or
notification may precede commit while card and
health reads answer. A pack-only fact update must publish `neo.changed` after the fact commits.
A canonical null must survive repeat
preparation and a full isolated daemon reopen.

Retain `coding-todo-storage-activation.json`, proof.log and wrapper status. The
helper closes both daemons/transports; the wrapper removes its fresh HOME/data.
Run storage/cutover tests, the existing repository-policy journey and full check.
The storage unit fixtures explicitly inject an identity adapter only when seeding
legacy data; no runtime call site opts out. Nested preparation rollback remains
pinned in those units. This does not prove a deployed migration or GUI layout.
