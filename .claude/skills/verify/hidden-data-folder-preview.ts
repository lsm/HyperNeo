import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = process.argv[2];
assert.equal(process.env.NODE_ENV, 'test');
const home = join(run, 'home');
assert.equal(process.env.HOME, home);
const dataDir = join(home, '.hyperneo');
process.env.HYPERNEO_DATA_DIR = dataDir;
await mkdir(join(run, 'evidence'), { recursive: true });
await writeFile(join(run, 'bin/gh'), '#!/bin/sh\nexit 73\n', { mode: 0o755 });
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64'
);
const files: Record<string, string | Buffer> = {
  'work/scratch/hn-1/shot.png': png,
  'work/builds/hn-1/report.md': '# Build report\n',
  'work/evidence/todo/result.md': '# Result\n',
  'worktrees/fix/notes.md': '# Worktree notes\n',
  'work/gh-config/hn-1/hosts.yml': 'synthetic',
  'work/scratch/hn-1/.env': 'synthetic',
  'worktrees/fix/.git/notes.md': 'synthetic',
  'notes.md': 'data root',
};
for (const [path, body] of Object.entries(files)) {
  await mkdir(join(dataDir, path, '..'), { recursive: true });
  await writeFile(join(dataDir, path), body);
}
await mkdir(join(home, '.other'), { recursive: true });
await writeFile(join(home, '.other/notes.md'), 'other hidden');
const readable = Object.keys(files).slice(0, 4).map((path) => join(dataDir, path));
const refused = [
  ...Object.keys(files)
    .slice(4)
    .map((path) => join(dataDir, path)),
  join(home, '.other/notes.md'),
];

const app = await createDaemonApp({
  config: {
    ...getConfig({
      port: 0,
      host: '127.0.0.1',
      dbPath: join(run, 'data.db'),
      workspaceRoot: run,
    }),
    disableWorktrees: true,
  },
  standalone: false,
  verbose: false,
});
let ws: WebSocket | undefined;
const evidence: Record<string, unknown> = {};
try {
  await app.jobProcessor.stop();
  const workspace = join(run, 'workspace');
  await mkdir(workspace);
  await app.db.createSession({
    id: 'worker',
    title: 'Synthetic',
    workspacePath: workspace,
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    status: 'active',
    config: { model: 'synthetic' },
    metadata: {},
  } as never);
  const uuid = crypto.randomUUID();
  const text = [...readable, ...refused].map((path) => `\`${path}\``).join('\n');
  app.db.getSDKMessageRepo().saveSDKMessage('worker', {
    type: 'assistant',
    uuid,
    session_id: 'worker',
    parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  } as never);
  const db = app.db.getDatabase();
  const source = db
    .prepare('SELECT id FROM sdk_messages WHERE session_id = ? AND sdk_uuid = ?')
    .get('worker', uuid) as { id: string };
  ws = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  await new Promise((resolve, reject) => {
    ws!.onopen = resolve;
    ws!.onerror = reject;
  });
  const read = (reference: string) =>
    new Promise<{ accepted: boolean; reason?: string; kind?: string }>((resolve, reject) => {
      const id = crypto.randomUUID();
      const timeout = setTimeout(() => reject(new Error('RPC timeout')), 10000);
      ws!.onmessage = (event) => {
        const reply = JSON.parse(String(event.data));
        if ((reply.requestId ?? reply.id) !== id) return;
        clearTimeout(timeout);
        reply.error ? reject(new Error(JSON.stringify(reply.error))) : resolve(reply.data);
      };
      ws!.send(
        JSON.stringify({
          id,
          type: 'REQ',
          sessionId: 'global',
          method: 'operation.invoke',
          data: {
            name: 'file.reference.read',
            input: { sourceMessageOrCard: { kind: 'message', id: source.id }, reference },
          },
          timestamp: new Date().toISOString(),
          version: '1.0.0',
        })
      );
    });
  const results: Record<string, string> = {};
  for (const path of readable) {
    const result = await read(path);
    results[path.slice(dataDir.length + 1)] = result.accepted ? `read ${result.kind}` : result.reason!;
    assert.equal(result.accepted, true, path);
  }
  for (const path of refused) {
    const result = await read(path);
    results[path.slice(home.length + 1)] = result.accepted ? 'read' : result.reason!;
    assert.equal(result.reason, 'forbidden', path);
  }
  evidence.results = results;
  evidence.passed = true;
} finally {
  ws?.close();
  await app.cleanup();
  await writeFile(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}
console.log(JSON.stringify(evidence, null, 2));
