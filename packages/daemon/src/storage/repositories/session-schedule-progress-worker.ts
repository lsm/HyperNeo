import { createHash } from 'node:crypto';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { NeoRepository } from './neo-repository.ts';
import { type SessionSchedule, SessionScheduleRepository } from './session-schedule-repository.ts';

class SessionScheduleProgress {
  constructor(private readonly db: Database) {}

  facts(kind: 'reminder' | 'self_wake', id: string) {
    const row = new SessionScheduleRepository(this.db).getBySource(kind, id);
    return row ? { digest: kind, summary: row.note ?? '' } : null;
  }

  list(target?: SessionSchedule['target']): SessionSchedule[] {
    return new SessionScheduleRepository(this.db).list(target);
  }

  listOwned(sessionId: string): SessionSchedule[] {
    return new SessionScheduleRepository(this.db).list(undefined, { owner: sessionId });
  }

  listForConversation(sessionId: string) {
    const neo = new NeoRepository(this.db);
    const id = neo.readConversationId();
    const current = id === null ? neo.defaultBinding()?.sessionId : `neo:${id}`;
    return current === sessionId ? this.listOwned(sessionId) : null;
  }

  selfWakes(target: SessionSchedule['target']): SessionSchedule[] {
    return new SessionScheduleRepository(this.db).list(target, 'self_wake');
  }

  get(id: string) {
    return new SessionScheduleRepository(this.db).get(id);
  }

  runs(id: string, limit: number) {
    const schedules = new SessionScheduleRepository(this.db);
    return schedules.get(id) ? schedules.listRuns(id, limit) : null;
  }

  candidates(sessionId?: string): SessionSchedule[] {
    return new SessionScheduleRepository(this.db).list(
      sessionId ? { adapter: 'hyperneo', id: sessionId } : undefined,
      'progress'
    );
  }

  digest(schedule: SessionSchedule, facts: string | null): string | null {
    const progress = new SessionScheduleRepository(this.db).progressKey(schedule);
    return (
      progress &&
      createHash('sha256')
        .update(JSON.stringify([facts, progress]))
        .digest('hex')
    );
  }
}

export const sessionScheduleProgressReads = defineRepositoryOp(
  'sessionSchedule.progressReads',
  'read',
  SessionScheduleProgress,
  [
    'digest',
    'candidates',
    'facts',
    'list',
    'listOwned',
    'listForConversation',
    'runs',
    'selfWakes',
    'get',
  ],
  ['digest', 'candidates', 'facts']
);
