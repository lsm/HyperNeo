# Search maintenance backup with an active reader

Use Bun 1.5.0 and a fresh disposable database with no daemon running.
Set DB_PATH to that database and HYPERNEO_DATA_DIR to the disposable directory.

1. Enable WAL, create a messages table, insert one row and run
   `PRAGMA wal_checkpoint(TRUNCATE)`.
2. On another connection, begin a transaction and select the row. Keep that
   transaction open while the first connection commits a second row.
3. Run `bun scripts/maintain-message-search-db.ts --yes --skip-vacuum`.
   Expect a nonzero exit, a blocked WAL checkpoint message and no backup.
4. Close the reader and repeat the command. Expect exit 0 and one backup.
   Open that backup independently and count both rows.

An exit of 0 with only one row in the first backup reproduces the bug.
