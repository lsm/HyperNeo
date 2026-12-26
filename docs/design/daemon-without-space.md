# A daemon that does not depend on Space

Status: proposal. No code changes here.
Builds on #14659 (merged as squash `2db797232d`), which moves the Space-only code that could move with the same behaviour.

## Goal

The daemon must work as if Space had never been written. Space may use the daemon; the daemon must not use Space.

Done means that `packages/daemon/src`:

- imports nothing from `packages/space`, except in the one loader file that starts Space when it is turned on;
- names no Space table, except in migrations that are already released;
- runs nothing that only does work for a Space.

## What #14659 already does

It moves about 7,400 lines: agent memory, the database query tool, evolution storage, the repeated-tool-error check, task records, and Space's live queries, client events and five session operations. This design does not repeat any of it.

About 1,500 lines outside the schema folder stay, plus the old migrations inside it. They stay because the daemon and Space share something there, so each needs a decision. This document makes those decisions.

#14659 merged unchanged from the reviewed head, so what it leaves behind is exactly what is listed above; each item gets a decision below.

## What needs a design

| What stays | Why the daemon has it | Does the daemon need it? | Decision |
|---|---|---|---|
| GitHub settings | One watcher handles the daemon's own repositories and Space's | Watching: yes. Space's tables: no | The daemon owns the watcher, see below |
| Migrations 13–227 and what they import | They run in one numbered list | No. Every supported database has finished them | Delete, see below |
| Workflow version code (114 lines) | Migration 566 imports it | Only for Space rows | Move with the Space half of 566 |
| Worker template list (237) | Starting a worker looks its template up in this list | Only `worker.desktop`. No daemon code asks for another one | Start the desktop worker from `lib/desktop/worker-profile.ts`, which already holds its prompt and tools. Move the list to Space |
| Tool limits for a worker (21) | Used when the desktop worker starts | Yes | Keep, under `lib/tools` |
| Space caller check (34) | Two session-settings operations use it to refuse agents outside the target's Space | The refusal, yes. The Space rule, no | The daemon refuses agents other than Neo unless an extension allows the call. The rule moves to Space |
| Interfaces Space plugs into | `app.ts`, sessions, session copies and the RPC setup name Space types | An extension point: yes. Space types: no | One neutral contract, see below |
| Space tables named inside general queries | Message search, session status, inventory, tool defaults | No | An extension supplies its part of the query |

`session-input-evidence.ts` (once `space-input-evidence.ts`) reads the input and replies of any session, so it stays in the daemon.

## The three larger parts

### GitHub becomes the daemon's own watcher

The daemon already has its own tables, `github_session_watched_repos` and `github_session_source_settings`. Three things still tie it to Space.

1. **A second copy of the settings.** Every change is also written to `space_external_event_source_configs`, and the watcher reads that copy to decide whether a source is on. Without Space the table does not exist, so the watcher cannot see that its own source was turned off. The copy is always built from the settings tables, so read those instead and delete the code for the copy. The old table stays, unused.
2. **Space's table names.** Space gives the daemon the names of its two GitHub tables when it registers its schema. The watcher goes through its own tables plus any registered ones and never names Space.
3. **The 15 `space.github.*` requests.** In this repository only the Space settings page calls them. They move to Space and call the watcher.

The webhook address `/webhook/github/space` stays, because it is registered at GitHub for existing repositories. Space registers it, so without Space it answers 404.

### One contract for extensions

After #14659 Space still connects in several ways: `SchemaExtension`, `DaemonExtension`, `SpaceRpc`, `SpaceSessionPort`, `SessionSpacePort`, a list of separate factories in its module, and five type imports in `app.ts`. Extend the two neutral ones and delete the others:

- `SchemaExtension` (storage): tables, migrations, database operations, GitHub tables, and the extension's part of shared queries.
- `DaemonExtension` (running code): operations, requests, live queries, client events, built-in skills, and session hooks.

The session hooks cover what sessions already ask Space: which role a session has, whether it may start now, what happened in its tools, whether it may be copied, and whether a caller may change it. Sessions also listen for Space's workflow events, and deleting or archiving one sends a Space event; both move behind these hooks. With no extension there is no hook, and the daemon uses its own default.

`space-module-loader.ts` and the `HYPERNEO_SPACE` switch remain the only places that know Space exists.

### Old databases keep upgrading

**Superseded:** the oldest supported database is now v0.77.0 (migration 607), and the numbered migrations up to 607 are deleted. An older database is refused before anything is written, with a message to start it once with v0.77.0. The rest of this section describes the earlier floor.

#7209 made the daemon refuse any database older than migration 238 before it writes anything. That check reads only the highest marker, and 238 is out of order: every release that has it runs 13–227, then 238, then 228–237. So marker 238 proves that 13–227 are done, but not 228–237.

An upgrade that stopped right after 238 is therefore accepted with 228–237 still waiting. With Space off, the Space ones among them (228–231 and 233) keep waiting until Space is turned on. They change stored data: 228 turns each workflow step's old agent link into an agent template. Deleting them would leave that data unconverted.

#7198 planned to delete 1–238 and stopped after 1–12. Delete only 13–227. Keep 228–238 in their current order, so waiting ones still run as they do today. The check at start does not change.

- **Older than 238:** no change. The daemon still says to upgrade through v0.41.0–v0.44.x first.
- **238 or newer:** no change. Deleting 13–227 deletes code that does not run, and anything still waiting from 228–237 runs as before.
- **Two repair steps sit between those migrations without a number, so they run at every start.** The one for replaced messages stays in the daemon. The one for workflow artifacts moves to Space, because only Space has that table.
- **Migration 566 is split in two,** as 420 and 444 already are. The daemon half updates sessions, settings, goals and todos. The Space half gets its own marker, `space_migration_566`, and runs when Space is on. Running it again on an upgraded database changes nothing: it turns old thinking names into new ones and leaves new names alone.
- **Later migrations that mention Space tables stay as they are:** 410, 420, 444 and 505. They are released history.

Each step that touches the schema must show that a fresh database, a v0.41.0 database and a current one end with the same tables as before, with Space on, off, and turned on later. Two existing tests already compare these, `schema-equivalence.test.ts` and `space-schema-extension.test.ts`; they stay and must keep passing.

Step 2 first adds a test for the interrupted upgrade: a v0.41.0 database with marker 238 present, 228–237 missing, and a workflow step that 228 must convert. It opens the database with Space on, and with Space off and then on. With Space off, 228 stays unmarked and the step is untouched. Once Space is on, 228 is marked and the step has its template. The test must pass before and after the deletion.

## Steps

Each step is one or more PRs from `dev` after #14659 has merged, and each builds and passes alone. A moved file changes only its import paths. Estimates leave out moved lines, which are given separately.

1. **Add a check that stops new Space use.** It fails when daemon code imports Space or names a Space table. It has two lists of exceptions:
   - Permanent, by file name: `space-module-loader.ts` may import Space, and the released migration files 232, 234, 237, 238, 410, 420, 444 and 505 may name Space tables. Neither may do the other, and nothing is added to this list.
   - Temporary: every other file that still does either. This list may only shrink, and the later steps empty it.

   Estimate: 3 files, 90 lines, 60 test lines.
2. **Delete migrations 13–227** and close #7198, keeping 228–238: first the interrupted-upgrade test, then the 8 in Space, then the daemon's, cut by number range. Four table-creation files (392 lines) and `slug.ts` (104) move to Space.
   Estimate: 29 files, 11,300 lines, 22,900 test lines, nearly all removed. Another 16 test files also cover newer migrations and are trimmed.
3. **Split migration 566** and move the workflow version code and migration 265 (131 lines).
   Estimate: 7 files, 130 lines, 120 test lines.
4. **Start the desktop worker from its own profile** and move the template list (237 lines moved).
   Estimate: 6 files, 60 lines, 60 test lines.
5. **Give session settings the daemon's own caller rule** and move the Space rule (34 lines moved).
   Estimate: 5 files, 60 lines, 60 test lines.
6. **Separate GitHub.** Three PRs: read the settings directly and drop the copy; take table names from the extension; move the 15 requests (345 lines moved).
   Estimate: 26 files, 450 lines, 370 test lines.
7. **Use one extension contract.** Two PRs: the session hooks, then the remaining interfaces and `app.ts`.
   Estimate: 18 files, 380 lines, 180 test lines.
8. **Remove Space tables from general queries.** Two PRs: tool defaults; then search, session status and inventory. The temporary list from step 1 is now empty, so delete it. The check and its permanent exceptions stay.
   Estimate: 14 files, 320 lines, 240 test lines.

Step 2 comes before 4, because the old migrations also use the template list. Step 7 comes after 5. The others can go in any order, with 8 last.

## How each step is proved

- With Space off: a fresh daemon starts, runs a session and a desktop worker, watches a repository, and creates no Space table.
- With Space on: the Space online tests pass, and an existing Space database opens with its data.

## Not part of this

- The Space package itself, the Space pages in the web app, and the wire types in `packages/shared`.
- Renaming stored names, such as the `space_id` column on sessions and the session types. The daemon treats them as plain labels, and renaming them would need a risky migration for no gain.
- Giving ordinary sessions the repeated-tool-error check. It could help them, but that is a new behaviour and needs its own decision.
