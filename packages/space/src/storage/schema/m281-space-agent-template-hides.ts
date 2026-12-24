import type { Database } from '../../../../daemon/src/storage/sqlite-compat.ts';
import { createSpaceAgentTemplateHidesTable } from '../../../../daemon/src/storage/schema/space-agent-templates.ts';

export function runMigration281(db: Database): void {
  createSpaceAgentTemplateHidesTable(db);
}
