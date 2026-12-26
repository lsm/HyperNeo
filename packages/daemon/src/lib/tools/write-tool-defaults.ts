import type { Database } from '../../storage/database.ts';
import {
  toolDefaultTransitions,
  type ToolDefaultTransition,
} from '../../storage/repositories/tool-default-transition.ts';

export async function writeToolDefaults(
  db: Pick<Database, 'gateway'>,
  request: ToolDefaultTransition
) {
  const result = await db.gateway.call(toolDefaultTransitions, 'apply', request);
  if (!result.ok) throw new Error(result.reason);
  return result;
}
