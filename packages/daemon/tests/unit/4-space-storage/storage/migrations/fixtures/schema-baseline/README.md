# Migration baseline fixtures

`v0.77.0.sql` and `v0.77.0-space.sql` were generated from the unmodified `v0.77.0` tag,
commit `fa4f16cb68a72592539ad5d3d5796faf90ac71c3`, using Bun 1.5.0, with Space off and on.
The tag's final numbered migration is 607. Each dump contains all schema objects and
migration markers from a fresh database made with that code; it contains no user data.
Marker timestamps are fixed at 1.

To reproduce, extract that commit into a disposable directory and run
`bun install --frozen-lockfile` there. From the repository root, run:

```sh
bun packages/daemon/tests/unit/4-space-storage/storage/migrations/fixtures/schema-baseline/capture-schema.ts /absolute/path/to/tag-checkout /absolute/path/to/v0.77.0.sql
bun packages/daemon/tests/unit/4-space-storage/storage/migrations/fixtures/schema-baseline/capture-schema.ts /absolute/path/to/tag-checkout /absolute/path/to/v0.77.0-space.sql space
```

The capture runs migrations, creates tables, and configures FTS in the same order as
DatabaseCore startup, using only an in-memory database. SQLite recreates implicit indexes
and FTS shadow tables when the dump is loaded.

`schema-equivalence.test.ts` compares these fixtures with fresh and upgraded databases made
by the code under test: SQL tokens, table_xinfo, foreign keys and index lists. Its tokenizer
ignores comments, whitespace and optional double quotes around simple identifiers.

The production `baseline-v077.json` and `baseline-space-v077.json` hold what the numbered
migrations up to 607 leave behind, one SQL statement per array element, ordered tables,
indexes, views, triggers. They omit `migration_markers` (the runner creates it) and FTS
shadow tables. `createTables` adds the rest at every start, as before.

The daemon baseline leaves out `task_message_rows`, its index and its triggers: Space's
schema extension creates them. A v0.77.0 database keeps the ones it has.

Migrations up to 607 are deleted. Number new ones from 608.
