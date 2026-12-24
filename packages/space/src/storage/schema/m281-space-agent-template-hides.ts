import type { Database } from '../../../../daemon/src/storage/sqlite-compat.ts';
import { createSpaceAgentTemplateHidesTable } from './space-agent-templates.ts';

export function runMigration281(db: Database): void {
  createSpaceAgentTemplateHidesTable(db);
}
