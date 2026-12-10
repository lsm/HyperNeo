import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { connectCodexAppServer } from '../../../packages/daemon/src/lib/drivers/codex-app-server.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const [home, realSocket] = process.argv.slice(2);
const codex = join(home, '.codex');
mkdirSync(join(codex, 'app-server-control'), { recursive: true });
const state = new Database(join(codex, 'state_5.sqlite'));
state.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, approval_mode TEXT);
CREATE TABLE projects (id TEXT, name TEXT);
CREATE TABLE project_roots (project_id TEXT, path TEXT);`);
state.close();

async function rateLimits(): Promise<unknown> {
  if (!realSocket) return JSON.parse(readFileSync(join(home, 'codex-plan.json'), 'utf8'));
  const server = await connectCodexAppServer(realSocket);
  try {
    return await server.call('account/rateLimits/read', {});
  } finally {
    await server.close();
  }
}

const http = createServer();
new WebSocketServer({ server: http }).on('connection', (socket) => {
  socket.on('message', async (bytes) => {
    const { id, method } = JSON.parse(String(bytes));
    appendFileSync(join(home, 'codex-calls.log'), `${method}\n`);
    if (id === undefined) return;
    const answer =
      method === 'account/rateLimits/read'
        ? existsSync(join(home, 'signed-out'))
          ? { error: { code: -32600, message: 'synthetic@example.test is signed out' } }
          : await rateLimits().then(
              (result) => ({ result }),
              () => ({ error: { code: -32603, message: 'read failed' } })
            )
        : { result: method === 'thread/loaded/list' ? { data: [], nextCursor: null } : {} };
    socket.send(JSON.stringify({ id, ...answer }));
  });
});
http.listen(join(codex, 'app-server-control/app-server-control.sock'));
