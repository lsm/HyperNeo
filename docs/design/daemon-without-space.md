# A daemon that does not depend on Space

Status: proposal. No code changes here.
Read on `dev` at `6fbf51646a`, after #14589 and #14605.

## Goal

The daemon must work as if Space had never been written. Space may use the daemon; the daemon must not use Space.

Done means that `packages/daemon/src`:

- imports nothing from `packages/space`, except in the one loader file that starts Space when it is turned on;
- names no Space table, except in migrations that are already released;
- runs nothing that only does work for a Space.

## What the study found

**Most of the leftover code is not needed by the daemon.** It is still there because one shared file refers to it. Only small parts are really used: reading a session's messages and state, the desktop worker's settings, and GitHub watching.

**The old migrations can go.** #7209 made the daemon refuse any database older than migration 238 before it writes anything. Every supported database already has migrations 13–238 marked as done, so they never run. #7198 planned to delete them and stopped after 1–12.

**There is more than 2,300 lines.** That count missed about 4,200 lines that only Space uses but whose names do not say so: agent memory, the agents' database query tool, the live queries for Space tasks, and the repeated-tool-error check.

## Each use, and what happens to it

| What | Why the daemon has it | Does the daemon need it? | Decision |
|---|---|---|---|
| Evolution evidence (590 lines) and the repeated-tool-error check (343) | Every session calls the check on each tool result | No. It stops at once unless the session belongs to a Space task with an evolution scope | Move to Space, behind one session hook |
| Built-in worker templates (262) | Starting a worker looks its template up in the Space list | Only `worker.desktop`. No daemon code asks for another one | Start the desktop worker from `lib/desktop/worker-profile.ts`, which already holds its prompt and tools. Move the list to Space |
| Tool limits for a worker (21) | Used when the desktop worker starts | Yes | Keep, under `lib/tools` |
| Session reading (248) | One file holds two jobs | Reading messages and state: yes (about 100 lines). Listing the sessions of a Space: no | Keep the first part as `session-reads.ts`. Move the rest to Space |
| `session.list`, `session.get`, `session.message.list`, `session.state.update`, `session.interrupt` operations (491) | Registered with the other session operations | No. Each one requires a Space. The web app's `session.list` and `session.get` requests are separate handlers and stay | Move to Space, same names |
| Space caller check (34) | Two session-settings operations use it to refuse agents outside the target's Space | The refusal, yes. The Space rule, no | The daemon refuses agents other than Neo unless an extension allows the call. The rule moves to Space |
| GitHub settings | The watcher handles the daemon's own repositories and Space's in one loop | Watching: yes. Space's tables: no | See below |
| Agent memory (1,099) | A cleanup job, registered only when Space is on | No. Neo has its own memory and shares only the text-embedding helper | Move to Space. Keep the helper |
| Database query tool (1,352) | Its worker file lives in the daemon | No. Only Space starts it | Move to Space |
| Live queries for Space tasks (1,448) and task records (413) | One shared query list and one shared event bridge | No | Move to Space. An extension can add its own queries and events |
| Workflow version code (141) | Migration 566 | Only for Space rows | Move with the Space half of 566 |
| Interfaces Space plugs into | `app.ts` and the RPC setup name Space types | An extension point: yes. Space types: no | One neutral contract, see below |
| Space tables named inside general queries | Message search, session status, inventory, tool defaults | No | An extension supplies its part of the query |

`space-input-evidence.ts` is only badly named: it reads the input and replies of any session. Rename it.

## The three parts that need a design

### GitHub becomes the daemon's own watcher

The daemon already has its own tables, `github_session_watched_repos` and `github_session_source_settings`. Three things still tie it to Space.

1. **A second copy of the settings.** Every change is also written to `space_external_event_source_configs`, and the watcher reads that copy to decide whether a source is on. Without Space the table does not exist, so the watcher cannot see that its own source was turned off. The copy is always built from the settings tables, so read those instead and delete the code for the copy. The old table stays, unused.
2. **Space's table names.** Space gives the daemon the names of its two GitHub tables when it registers its schema. The watcher goes through its own tables plus any registered ones and never names Space.
3. **The 15 `space.github.*` requests.** In this repository only the Space settings page calls them. They move to Space and call the watcher.

The webhook address `/webhook/github/space` stays, because it is registered at GitHub for existing repositories.

### One contract for extensions

Today Space connects through `SchemaExtension`, `DaemonExtension`, `SpaceRpc`, `SpaceSessionPort`, `SessionSpacePort` and five type imports in `app.ts`. Extend the two neutral ones and delete the others:

- `SchemaExtension` (storage): tables, migrations, database operations, GitHub tables, and the extension's part of shared queries.
- `DaemonExtension` (running code): operations, requests, live queries, client events, built-in skills, and session hooks.

The session hooks cover what sessions already ask Space: which role this session has, whether it may start now, what happened in its tools, and whether a caller may change it. With no extension there is no hook, and the daemon uses its own default.

`space-module-loader.ts` and the `HYPERNEO_SPACE` switch remain the only places that know Space exists.

### Old databases keep upgrading

- **Older than 238:** no change. The daemon already refuses them and says to upgrade through v0.41.0–v0.44.x first.
- **238 or newer:** no change. Deleting 13–238 deletes code that does not run.
- **Two repair steps sit between those migrations without a number, so they run at every start.** The one for replaced messages stays in the daemon. The one for workflow artifacts moves to Space, because only Space has that table.
- **Migration 566 is split in two,** as 420 and 444 already are. The daemon half updates sessions, settings, goals and todos. The Space half gets its own marker, `space_migration_566`, and runs when Space is on. Running it again on an upgraded database changes nothing: it turns old thinking names into new ones and leaves new names alone.
- **Later migrations that mention Space tables stay as they are:** 410, 420, 444 and 505. They are released history.

Each step that touches the schema must show that a fresh database, a v0.41.0 database and a current one end with the same tables as before, with Space on, off, and turned on later. Two existing tests already compare these, `schema-equivalence.test.ts` and `space-schema-extension.test.ts`; they stay and must keep passing.

## Steps

Each step is one or more PRs from `dev`, and each builds and passes alone. A moved file changes only its import paths. Estimates leave out moved lines, which are given separately.

1. **Add a check that stops new Space use.** It fails when daemon code imports Space or names a Space table. It starts with today's list of files, and that list may only shrink. The later steps empty it.
   Estimate: 3 files, 90 lines, 60 test lines.
2. **Delete migrations 13–238** and finish #7198: first the 13 in Space, then the daemon's, cut by number range. Four table-creation files (392 lines) and `slug.ts` (104) move to Space.
   Estimate: 40 files, 12,800 lines, 26,000 test lines, nearly all removed. Another 16 test files also cover newer migrations and are trimmed.
3. **Split migration 566** and move the workflow version code and migration 265 (158 lines).
   Estimate: 7 files, 130 lines, 120 test lines.
4. **Move evolution evidence** and the repeated-tool-error check behind the session hook (933 lines moved).
   Estimate: 8 files, 150 lines, 100 test lines.
5. **Start the desktop worker from its own profile** and move the template list (262 lines moved).
   Estimate: 6 files, 60 lines, 60 test lines.
6. **Split session reading** and move the five operations and the caller rule (about 670 lines moved). Two PRs.
   Estimate: 12 files, 170 lines, 120 test lines.
7. **Separate GitHub.** Three PRs: read the settings directly and drop the copy; take table names from the extension; move the 15 requests (345 lines moved).
   Estimate: 26 files, 450 lines, 370 test lines.
8. **Move the tools only Space uses.** Three PRs: the query tool (1,352 lines), agent memory (1,099), and task queries and records (1,861).
   Estimate: 22 files, 230 lines, 150 test lines.
9. **Use one extension contract.** Two PRs: Space's client events, then the interfaces and `app.ts`.
   Estimate: 13 files, 420 lines, 200 test lines.
10. **Remove Space tables from general queries.** Two PRs: tool defaults; then search, session status and inventory. The list from step 1 is now empty, so delete it and keep the check.
    Estimate: 14 files, 320 lines, 240 test lines.

Step 2 comes before 4 and 5, because the old migrations also use that code. Step 9 comes after 4, 6 and 8. The others can go in any order.

## How each step is proved

- With Space off: a fresh daemon starts, runs a session and a desktop worker, watches a repository, and creates no Space table.
- With Space on: the Space online tests pass, and an existing Space database opens with its data.

## Not part of this

- The Space package itself, the Space pages in the web app, and the wire types in `packages/shared`.
- Renaming stored names, such as the `space_id` column on sessions and the session types. The daemon treats them as plain labels, and renaming them would need a risky migration for no gain.
- Giving ordinary sessions the repeated-tool-error check. It could help them, but that is a new behaviour and needs its own decision.
