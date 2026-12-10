import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

class SessionNativeIdReads {
  constructor(private readonly db: Database) {}

  claude(): Set<string> {
    return this.ids('SELECT sdk_session_id AS id FROM sessions WHERE sdk_session_id IS NOT NULL');
  }

  acp(): Set<string> {
    return this.ids(`SELECT acp_session_id AS id FROM sessions
      WHERE acp_session_id IS NOT NULL AND json_valid(config)
        AND json_extract(config, '$.provider') = 'acp'`);
  }

  private ids(sql: string): Set<string> {
    return new Set((this.db.prepare(sql).all() as { id: string }[]).map((row) => row.id));
  }
}

export const sessionNativeIdReads = defineRepositoryOp(
  'sessions.nativeIds',
  'read',
  SessionNativeIdReads,
  ['claude', 'acp']
);
