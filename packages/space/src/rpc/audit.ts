import { createAuditOperations } from '../audit/operations.ts';
import type { OperationDefinition } from '../../../daemon/src/lib/operations/registry.ts';
import type { FamilyOperationContext } from '../../../daemon/src/lib/rpc-handlers/family-operations/context.ts';

export function registerAuditOperations(context: FamilyOperationContext): OperationDefinition[] {
  return createAuditOperations({
    db: context.deps.db.getDatabase(),
  });
}
