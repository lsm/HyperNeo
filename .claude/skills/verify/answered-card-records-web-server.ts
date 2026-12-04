import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import type { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { DevicePairingRepository } from '../../../packages/daemon/src/storage/repositories/device-pairing-repository.ts';

export async function serveAnsweredCardWeb(
  app: Awaited<ReturnType<typeof createDaemonApp>>,
  run: string
) {
  const dist = resolve('packages/web/dist');
  assert(await Bun.file(join(dist, 'neo/index.html')).exists(), 'Build packages/web first');
  const pairing = new DevicePairingRepository(app.db.getDatabase());
  const front = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, server) {
      const refused = await app.guardRequest(request);
      if (refused) return refused;
      const { pathname } = new URL(request.url);
      if (pathname === '/ws') {
        const device = await app.authenticateUpgrade(request, '127.0.0.1');
        if (!device) return new Response('Unauthorized', { status: 401 });
        if (server.upgrade(request, { data: { connectionSessionId: 'global', device } })) return;
        return new Response('Upgrade failed', { status: 500 });
      }
      const file = Bun.file(join(dist, pathname === '/neo' ? 'neo/index.html' : pathname));
      return (await file.exists()) ? new Response(file) : new Response('Not found', { status: 404 });
    },
    websocket: createWebSocketHandlers(app.transport, app.sessionManager),
  });
  return {
    async check(phase: 'timeline' | 'recent', ids: string[]) {
      const { code } = pairing.createCode('human', null, true, Date.now());
      const child = Bun.spawn({
        cmd: [
          'node', join(import.meta.dir, 'answered-card-records-web.mjs'), phase, run,
          String(front.port), String(app.server.port), ...ids,
        ],
        env: { ...process.env, PAIR_CODE: code },
        stdout: 'inherit',
        stderr: 'inherit',
      });
      assert.equal(await child.exited, 0, `Browser phase: ${phase}`);
    },
    close: () => front.stop(true),
  };
}
