import { defineDbOp } from '../../../daemon/src/storage/db-gateway/db-op.ts';
import type { Database } from '../../../daemon/src/storage/sqlite-compat.ts';
import type { AgentMemoryRow } from './agent-memory-repository.ts';

export const agentMemoryPageRead = defineDbOp({
  name: 'agent.memory.page.read',
  mode: 'read',
  run: (db: Database, input: { spaceId: string; limit: number; offset: number }) => {
    const { spaceId, limit, offset } = input;
    return db
      .prepare(
        `SELECT * FROM space_agent_memory
				 WHERE space_id = ?
				 ORDER BY updated_at DESC, key ASC
				 LIMIT ? OFFSET ?`
      )
      .all(spaceId, limit, offset) as AgentMemoryRow[];
  },
});
