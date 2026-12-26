import { realpathSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const { VERIFY_PORT: port, HYPERNEO_DATA_DIR: dataDir, RUN: run } = process.env;
const [, , out, workspace] = process.argv;
if (!port || !out || !workspace || !dataDir || !run)
  throw new Error('usage: with-run.sh work-message-rpc.sh <port> <evidence-file>');
if (port === '8399' || realpathSync(dataDir) !== join(realpathSync(run), 'data'))
  throw new Error('refusing to drive a daemon outside this verify run');

const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
  headers: { authorization: `Bearer ${await readLocalCredential()}` },
} as unknown as string[]);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});

const waiting = new Map<string, (value: unknown) => void>();
const events: any[] = [];
ws.onmessage = (event) => {
  const message = JSON.parse(String(event.data));
  if (String(message.method).startsWith('liveQuery.')) events.push(message);
  waiting.get(message.requestId ?? message.id)?.(
    message.error ? { error: message.error } : message.data
  );
};

const transcript: string[] = [];
const volatile = /(^at|At|At_ms|timestamp|Ms|rowid|duration_ms|duration_api_ms|^end)$/;
async function call(method: string, data: unknown = {}): Promise<any> {
  const id = crypto.randomUUID();
  const reply = await new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 60_000);
    waiting.set(id, (value) => {
      clearTimeout(timer);
      resolve(value);
    });
    ws.send(
      JSON.stringify({
        id,
        type: 'REQ',
        sessionId: 'global',
        method,
        data,
        timestamp: new Date().toISOString(),
        version: '1.0.0',
      })
    );
  });
  const stable = JSON.stringify([method, data, reply], (key, value) =>
    volatile.test(key) ? '<time>' : value
  )
    .replaceAll(workspace, '<workspace>')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>');
  transcript.push(stable);
  return reply;
}

const op = (name: string, input: unknown = {}) => call('operation.invoke', { name, input });
const must = (ok: unknown, label: string) => {
  if (!ok) throw new Error(`${label}: ${transcript.at(-1)}`);
};

await call('providers.create', {
  params: {
    providerId: 'anthropic',
    displayName: 'Anthropic (dev proxy)',
    kind: 'built_in',
    authType: 'api_key',
    isEnabled: true,
    isDefault: true,
    sortOrder: 0,
  },
  credentials: { apiKey: 'sk-devproxy-test-key' },
});
await call('models.list', { useCache: false, forceRefresh: true });
await op('settings.model.set', { model: 'no-such-model' });
const set = await op('settings.model.set', { model: 'claude-sonnet-5-6', provider: 'anthropic' });
must(set.ok, 'set model failed');
await op('settings.model.get');
await op('settings.provider.usage', { providerId: 'missing' });

await call('workspace.add', {});
await call('workspace.add', { path: 7 });
await call('workspace.add', { path: workspace });
await call('workspace.history', { includeRepositoryProjects: true });
await call('workspace.remove', {});
await call('workspace.remove', { path: workspace });
await call('workspace.remove', { path: workspace });

const created = await call('session.create', {
  workspacePath: workspace,
  worktreeMode: 'direct',
  title: 'Journey',
  config: { provider: 'anthropic', model: 'claude-sonnet-5-6', thinkingLevel: 'low' },
});
const sessionId = created.sessionId;
must(sessionId, 'no session');
const ref = { adapter: 'hyperneo', id: sessionId };

await call('question.respond', { sessionId: 'missing', toolUseId: 'x', responses: [] });
await call('question.respond', { sessionId, toolUseId: 'x', responses: [] });
await call('question.saveDraft', { sessionId: 'missing', draftResponses: [] });
await call('question.saveDraft', { sessionId, draftResponses: [] });
await call('question.cancel', { sessionId: 'missing', toolUseId: 'x' });
await call('question.cancel', { sessionId, toolUseId: 'x' });

const turnDone = async () => {
  for (let tries = 0; tries < 120; tries++) {
    const reply = await op('work.status', { ref });
    transcript.pop();
    if (reply.value?.status === 'done') return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('turn did not finish');
};
const sent = await op('work.send', { ref, message: 'hello journey', mode: 'auto' });
must(sent.ok, 'send failed');
await turnDone();
await op('work.status', { ref });
await op('work.rename', { ref, title: 'Journey renamed' });
await op('work.find', { id: sessionId, adapters: ['hyperneo'], localOnly: true });
await op('work.read', { sessionId, adapter: 'hyperneo' });
await op('neo.session.archive', { ref });
await op('neo.session.archive', { ref });
await call('session.unarchive', { sessionId });
await call('session.unarchive', { sessionId: 'missing' });
const started = await op('work.start', {
  adapter: 'hyperneo',
  title: 'Started by journey',
  message: 'hello again',
  model: 'claude-sonnet-5-6',
  provider: 'anthropic',
  effort: 'low',
  place: { machine: hostname(), folder: workspace, name: 'workspace' },
});
must(started.ok, 'start failed');

const upload = await fetch(`http://127.0.0.1:${port}/api/attachments/${'a'.repeat(64)}`, {
  method: 'PUT',
  headers: { 'content-type': 'image/png' },
  body: 'x',
});
const image = await fetch(`http://127.0.0.1:${port}/api/sessions/x/messages/y/images/0`);
transcript.push(JSON.stringify(['http', upload.status, image.status]));

writeFileSync(out, `${transcript.join('\n')}\n`);
console.log(`PASS ${transcript.length} calls`);
ws.close();
