import { createAuditOperations } from '../../audit/operations.ts';
import type { OperationDefinition } from '../../operations/registry.ts';
import type { FamilyOperationContext } from './context.ts';

export function registerAuditOperations(context: FamilyOperationContext): OperationDefinition[] {
  return createAuditOperations({
    db: context.deps.db.getDatabase(),
  });
}
