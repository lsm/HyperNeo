import { createHash } from 'node:crypto';
import { enqueueMailboxEntry } from '../../lib/mailbox/enqueue.ts';
import { createMailboxEntry } from '../../lib/mailbox/entry.ts';
import { parseAddress } from '../../lib/mailbox/address.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { JobQueueRepository } from './job-queue-repository.ts';

const RETIRED = 'retired: the Claude Desktop plugin bridge was removed';

function retire(db: Database): number {
  const jobs = new JobQueueRepository(db);
  const stranded = db
    .prepare(
      `SELECT id FROM job_queue
       WHERE queue >= 'claude_desktop_mods:' AND queue < 'claude_desktop_mods;'
         AND status IN ('pending', 'processing')`
    )
    .all() as { id: string }[];
  for (const { id } of stranded) {
    const job = jobs.markDeadIfActive(id, RETIRED);
    if (!job) continue;
    const { from, sessionId, kind, instanceId } = job.payload;
    const to = parseAddress(String(from));
    if (to?.kind !== 'session') continue;
    const fate =
      instanceId === undefined
        ? 'It was not delivered; send it again if it is still needed.'
        : 'It may already have reached the worker and was not replayed; check the worker before sending it again.';
    const outcome = enqueueMailboxEntry(
      jobs,
      createMailboxEntry({
        to,
        origin: `driver:claude-desktop:${String(sessionId)}`,
        messageUuid: createHash('sha256').update(`${id}:${RETIRED}`).digest('hex'),
        message: {
          type: 'user',
          inputKind: 'system',
          parent_tool_use_id: null,
          message: {
            role: 'user',
            content: `Claude Desktop ${String(kind)} ${id} was ${RETIRED}. ${fate}`,
          },
        },
      })
    );
    if (outcome.kind === 'rejected') throw new Error(outcome.reason);
  }
  return stranded.length;
}

export const retireClaudeDesktopOutbox = defineDbOp({
  name: 'claudeDesktop.outbox.retire',
  mode: 'write',
  run: (db: Database, _args: null): number => db.transaction(() => retire(db), 'immediate')(),
});
