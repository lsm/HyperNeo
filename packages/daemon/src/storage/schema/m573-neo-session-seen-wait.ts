import type { Database } from '../sqlite-compat.ts';
import { addNeoSessionSeenColumn } from './m483-neo-session-seen-question.ts';

export function runMigration573(db: Database): void {
  addNeoSessionSeenColumn(db, 'question_wait');
}
