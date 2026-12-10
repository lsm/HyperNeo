import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import type { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';

type App = Awaited<ReturnType<typeof createDaemonApp>>;

export const neoClones = (app: App) =>
  app.db
    .getDatabase()
    .prepare(
      "SELECT id, parent_id AS parent, status FROM sessions WHERE id LIKE 'neo:clone:%' ORDER BY created_at, rowid"
    )
    .all() as { id: string; parent: string; status: string }[];

export async function finishNeoClones(
  app: App,
  service: ReturnType<typeof createNeoService>,
  events = app.internalEventBus
) {
  const live = neoClones(app).filter(({ status }) => !['ended', 'archived'].includes(status));
  for (const { id } of live) {
    app.db
      .getDatabase()
      .prepare(
        `UPDATE job_queue SET status = 'completed' WHERE queue = 'mailbox'
          AND json_extract(payload, '$.to.sessionId') = ?`
      )
      .run(id);
    await events.publish('session.updated', {
      sessionId: id,
      processingState: { status: 'processing' },
    });
    await app.db.saveSDKMessage(id, {
      type: 'result', subtype: 'success', is_error: false, uuid: crypto.randomUUID(), session_id: id,
      duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: 'done', total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
    } as never);
    await events.publish('session.updated', {
      sessionId: id,
      processingState: { status: 'idle' },
    });
  }
  const deadline = performance.now() + 10_000;
  while (service['attentionClone'].state().running) {
    assert(performance.now() < deadline, 'the finished clone did not release its items');
    await delay(25);
  }
}
