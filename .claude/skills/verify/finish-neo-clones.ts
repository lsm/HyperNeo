import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { createDaemonApp } from '../../../packages/daemon/src/app.ts';

type App = Awaited<ReturnType<typeof createDaemonApp>>;

export const neoClones = (app: App) =>
  app.db
    .getDatabase()
    .prepare(
      "SELECT id, parent_id AS parent, status FROM sessions WHERE id LIKE 'neo:clone:%' ORDER BY created_at, rowid"
    )
    .all() as { id: string; parent: string; status: string }[];

export async function finishNeoClones(app: App, events = app.internalEventBus) {
  for (const { id } of neoClones(app).filter(({ status }) => status !== 'ended')) {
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
    const deadline = performance.now() + 10_000;
    while (neoClones(app).find((clone) => clone.id === id)?.status !== 'ended') {
      assert(performance.now() < deadline, 'the finished clone did not end');
      await delay(10);
    }
    await delay(50);
  }
}
