import { defineRepositoryOp } from './db-gateway/db-op.ts';
import type { Database } from './sqlite-compat.ts';
import { readWorkInputTurn, type WorkTurn } from './work-turns.ts';

interface WorkInputIdentity {
  adapter: 'codex-desktop' | 'claude-code' | 'hyperneo';
  marker: string;
}

class WorkInputRepository {
  constructor(private readonly db: Database) {}

  find(sessionId: string, input: WorkInputIdentity): WorkTurn | null {
    const kind =
      input.adapter === 'hyperneo'
        ? 'message'
        : input.adapter === 'codex-desktop'
          ? 'codex'
          : 'claude';
    return readWorkInputTurn(this.db, sessionId, kind, input.marker);
  }
}

export const readWorkInput = defineRepositoryOp('workInput.read', 'read', WorkInputRepository, [
  'find',
] as const);
