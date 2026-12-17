import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import type { DaemonAppContext } from '../../../packages/daemon/src/app.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';

export async function verifyAnsweredCardsWeb(
  app: DaemonAppContext,
  run: string,
  language: 'en' | 'zh-Hans',
  phase: 'answers' | 'recent' | 'reference' | 'standalone' | 'refusal',
  pairCode: string,
  script = 'answered-card-records-web.mjs'
) {
  const dist = resolve('packages/web/dist');
  const front = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, server) {
      const refusal = await app.guardRequest(request);
      if (refusal) return refusal;
      const path = new URL(request.url).pathname;
      if (path === '/ws') {
        const device = await app.authenticateUpgrade(request, '127.0.0.1');
        if (!device) return new Response('Unauthorized', { status: 401 });
        if (server.upgrade(request, { data: { connectionSessionId: 'global', device } })) return;
        return new Response('Upgrade failed', { status: 500 });
      }
      const file = Bun.file(join(dist, path === '/neo' ? 'neo/index.html' : path));
      return (await file.exists())
        ? new Response(file)
        : new Response('Not found', { status: 404 });
    },
    websocket: createWebSocketHandlers(app.transport, app.sessionManager),
  });
  try {
    assert.notEqual(front.port, 8399);
    const child = Bun.spawn(
      [
        'node',
        join(import.meta.dir, script),
        String(front.port),
        String(app.server.port),
        run,
        language,
        phase,
      ],
      { stdin: new Blob([pairCode]), stdout: 'inherit', stderr: 'inherit' }
    );
    assert.equal(await child.exited, 0, `${language} ${phase} browser journey`);
  } finally {
    front.stop(true);
  }
}
