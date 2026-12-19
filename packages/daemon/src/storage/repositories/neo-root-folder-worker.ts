import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

export function readNeoRootFolder(db: Database): string | null {
  const row = db
    .prepare(
      `SELECT s.workspace_path AS folder
       FROM neo_session_bindings b
       JOIN sessions s ON s.id = b.session_id
       WHERE b.kind = 'neo'`
    )
    .get() as { folder: string | null } | null | undefined;
  return row?.folder ?? null;
}

export const neoRootFolderRead = defineDbOp({
  name: 'neo.rootFolder.read',
  mode: 'read',
  run: (db: Database) => readNeoRootFolder(db),
});
