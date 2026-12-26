import { SessionRepository } from '../../../daemon/src/storage/repositories/session-repository.ts';
import type { Session } from '../../../shared/src/types.ts';

export class SpaceSessionRepository extends SessionRepository {
  listSessionsBySpaceAgent(spaceId: string, agentId: string): Session[] {
    const stmt = this.db.prepare(
      `SELECT * FROM sessions
			 WHERE space_id = ?
			   AND json_extract(metadata, '$.promptProvenance.agentId') = ?
			 ORDER BY last_active_at DESC`
    );
    const rows = stmt.all(spaceId, agentId) as Record<string, unknown>[];

    return rows.map((r) => this.rowToSession(r));
  }

  countActiveSessionsByWorkspacePath(spaceId: string, workspacePath: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM sessions
          WHERE space_id = ?
            AND (workspace_path = ? OR main_repo_path = ?)
            AND status NOT IN ('archived', 'ended')`
      )
      .get(spaceId, workspacePath, workspacePath) as { c: number } | undefined;
    return row?.c ?? 0;
  }
}
