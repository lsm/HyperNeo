import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const { VERIFY_PORT: port, HYPERNEO_DATA_DIR: dataDir, RUN: run } = process.env;
const [, , out, workspace] = process.argv;
if (!port || !out || !workspace || !dataDir || !run)
  throw new Error('usage: with-run.sh settings-feed-rpc.sh <port> <evidence-file>');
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
const volatile = /(At|At_ms|timestamp|Ms|rowid|duration_ms|duration_api_ms|^end)$/;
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

const update = (updates: object) => call('settings.global.update', { updates });
const voice = { enabled: true, endpoint: 'https://voice.invalid/v1', model: 'm' };
await call('voice.testConnection');
await update({ judgeModel: null, thinkingLevel: 'nonsense' });
await update({ codexAppServerBridge: true });
await update({ voice: { ...voice, hostKey: { host: 'voice.invalid', apiKey: ' ' } } });
await update({ voice: { ...voice, hostKey: { host: 'other.invalid', apiKey: 'dummy' } } });
const saved = await update({ voice: { ...voice, apiKey: 'dummy-voice' } });
if (saved.settings?.voice?.hasApiKey !== true) throw new Error(`no key: ${transcript.at(-1)}`);
await call('voice.testConnection');
await update({ voice });
await update({ voice: { ...voice, hostKey: { host: 'voice.invalid', apiKey: 'dummy-host' } } });
await update({ voice: { ...voice, hasApiKey: false } });
await update({ exa: { apiKey: 'dummy-exa' } });
await update({ exa: {} });
await update({ exa: { hasApiKey: false } });
await update({ providerModelAllowlists: { anthropic: [' a ', ''] } });
await update({ providerModelAllowlists: {} });

await call('voice.stream.start', { encoding: 'mp3' });
await call('voice.stream.resume', { streamId: 'missing' });
await call('voice.stream.chunk', { streamId: 'missing', audioBase64: '' });
await call('voice.stream.stop', { streamId: 'missing' });
await call('voice.stream.cancel', { streamId: 'missing' });
await call('voice.transcribe.cancel', { transcriptionId: 'missing' });
await call('voice.transcribe', { transcriptionId: 'a', recordingId: 'b' });

const server = { name: 'journey-mcp', sourceType: 'stdio', command: 'true' };
await call('mcp.registry.create', { ...server, name: ' ' });
const made = await call('mcp.registry.create', server);
const serverId = made.server.id;
await call('mcp.registry.update', { id: '' });
await call('mcp.registry.update', { id: 'missing' });
await call('mcp.registry.update', { id: serverId, description: 'changed', enabled: false });
await call('mcp.registry.setEnabled', { id: serverId, enabled: 'yes' });
await call('mcp.registry.setEnabled', { id: serverId, enabled: true });

await call('skill.create', {});
const skill = await call('skill.create', {
  params: {
    name: 'journey-skill',
    displayName: 'Journey',
    description: 'd',
    sourceType: 'mcp_server',
    enabled: true,
    config: { type: 'mcp_server', appMcpServerId: serverId },
  },
});
if (!skill.skill) throw new Error(`no skill: ${transcript.at(-1)}`);
const skillId = skill.skill.id;
await call('skill.update', { id: skillId });
await call('skill.update', { id: skillId, params: { displayName: 'Renamed' } });
await call('skill.setEnabled', { id: skillId, enabled: false });
await call('skill.delete', { id: '' });
await call('skill.delete', { id: skillId });
await call('skill.delete', { id: skillId });
await call('skill.installFromGit', {});
await call('skill.installFromGit', { repoUrl: 'x' });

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
const created = await call('session.create', {
  workspacePath: workspace,
  worktreeMode: 'direct',
  title: 'Journey',
  config: { provider: 'anthropic', model: 'claude-sonnet-4-5', thinkingLevel: 'low' },
});
const sessionId = created.sessionId;
if (!sessionId) throw new Error(`no session: ${transcript.at(-1)}`);
for (const selected of [false, true]) {
  const result = await call('operation.invoke', { name: 'session.tools.setChoice', input: { sessionId, key: `mcp:${serverId}`, selected } });
  if (!result?.ok) throw new Error('session tool choice refused');
}
await call('session.mcp.list', { sessionId });
await call('mcp.registry.delete', { id: '' });
await call('mcp.registry.delete', { id: serverId });
await call('mcp.registry.delete', { id: serverId });

const feed = { queryName: 'messages.bySession.compact', params: [sessionId, 50] };
await call('liveQuery.subscribe', { ...feed, queryName: 'nope', subscriptionId: 'bad' });
await call('liveQuery.subscribe', { ...feed, params: [sessionId, 0], subscriptionId: 'bad' });
await call('liveQuery.subscribe', { ...feed, subscriptionId: 'feed' });
await call('message.send', { sessionId, content: 'hello journey' });
const exported = async () => {
  for (let tries = 0; tries < 120; tries++) {
    const reply = await call('session.export', { sessionId });
    const done = reply.markdown?.includes('## Result');
    if (done) return;
    transcript.pop();
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`turn did not finish: ${JSON.stringify(await call('session.export', { sessionId }))}`);
};
await exported();
if (!events.some((event) => event.method === 'liveQuery.delta')) throw new Error('no delta');
await call('liveQuery.unsubscribe', { subscriptionId: 'feed' });
await call('liveQuery.unsubscribe', { subscriptionId: 'feed' });
await call('message.sessionTranscript', { sessionId });
await call('message.sessionTurn', { sessionId, turnId: '' });
await call('message.sessionTurn', { sessionId, turnId: 'missing' });
await call('message.count', { sessionId });
await call('message.search', { query: '' });
await call('message.removeOutput', { sessionId: 'missing', messageUuid: 'x' });
await call('message.sdkMessage', { sessionId });

writeFileSync(out, `${transcript.join('\n')}\n`);
console.log(`PASS ${transcript.length} calls`);
ws.close();
