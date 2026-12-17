import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { neoTimelinePageReads } from '../../storage/repositories/neo-timeline-page.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { isLocalUser } from '../operations/caller.ts';
import type { OperationCaller } from '../operations/registry.ts';
import { presentNeoPreviewAsk } from './preview-context.ts';

export async function readNeoTimelinePage(
  db: Database,
  input: Parameters<InstanceType<typeof neoTimelinePageReads.Repository>['page']>[0],
  caller: OperationCaller
) {
  const page = await gatewayFor(db).call(neoTimelinePageReads, 'page', input, isLocalUser(caller));
  const rows = await Promise.all(
    page.rows.map(async (row) =>
      row.kind === 'human' ? { ...row, ask: await presentNeoPreviewAsk(row.ask, db, caller) } : row
    )
  );
  return { ...page, rows };
}
