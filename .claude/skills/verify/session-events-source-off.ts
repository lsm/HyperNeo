import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import type { GitHubEventExtension } from '../../../packages/daemon/src/lib/external-events/github/github-event-extension.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const spaceOn = process.env.HYPERNEO_SPACE === 'on';
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert.equal(process.env[key], undefined);
for (const name of ['workspace', 'evidence', 'bin']) mkdirSync(join(run, name), { recursive: true });

const PR = 'https://github.com/synthetic/watch/pull/8';
const now = Date.now();
const iso = (at: number) => new Date(at).toISOString();
const pull = {
  number: 8,
  title: 'Synthetic watch',
  state: 'open',
  merged: false,
  mergeable: true,
  html_url: PR,
  updated_at: iso(now),
  created_at: iso(now - 60000),
  head: { sha: 'a'.repeat(40), ref: 'synthetic' },
  base: { ref: 'dev' },
  user: { login: 'synthetic-author', type: 'User' },
};
const review = {
  id: 901,
  body: 'Please rename the helper',
  state: 'CHANGES_REQUESTED',
  submitted_at: iso(now + 1000),
  user: { login: 'synthetic-reviewer', type: 'User' },
  commit_id: 'a'.repeat(40),
  html_url: `${PR}#pullrequestreview-901`,
};
writeFileSync(join(run, 'fixture.json'), JSON.stringify({ pull, review }));
writeFileSync(join(run, 'phase'), 'quiet');
writeFileSync(
  join(run, 'bin/gh'),
  `#!${process.execPath}
const fs=require('node:fs'),root=${JSON.stringify(run)},args=process.argv.slice(2);
if(args[0]!=='api')process.exit(2);
const path=args.find(a=>a.startsWith('/repos/')||a.startsWith('repos/')||a==='/user'||a==='user');if(!path)process.exit(2);
const {pull,review}=JSON.parse(fs.readFileSync(root+'/fixture.json','utf8')),phase=fs.readFileSync(root+'/phase','utf8');
let body=[];
if(path.endsWith('user'))body={login:'synthetic-self'};
else if(/\\/pulls\\/8\\/reviews/.test(path))body=phase==='review'?[review]:[];
else if(/\\/pulls\\/8(?:\\?|$)/.test(path))body=pull;
else if(/\\/pulls(?:\\?|$)/.test(path))body=[pull];
else if(path.includes('/check-runs'))body={check_runs:[]};
fs.appendFileSync(root+'/evidence/requests.jsonl',JSON.stringify({path,phase})+'\\n');
if(args.includes('--include'))process.stdout.write('HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\nX-RateLimit-Remaining: 4900\\r\\nX-RateLimit-Limit: 5000\\r\\n\\r\\n');
process.stdout.write(JSON.stringify(body));
`,
  { mode: 0o700 }
);

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { createLocalSocket } = await import(
  '../../../packages/daemon/src/lib/pairing/local-credential.ts'
);
const { MessageHub, WebSocketClientTransport } = await import('../../../packages/shared/src/mod.ts');
const { ExternalEventExtensionConfigStore } = await import(
  '../../../packages/daemon/src/lib/external-events/extension-config-store.ts'
);

const network = globalThis.fetch;
globalThis.fetch = (() => {
  throw new Error('No real HTTP in this proof');
}) as typeof fetch;
const evidence: Record<string, any> = {};
const app = await createDaemonApp({
  config: {
    ...getConfig({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: join(run, 'workspace'),
    }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const client = new Client({ name: 'session-events-source-off-proof', version: '1' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
try {
  assert.notEqual(app.server.port, 8399);
  const raw = app.db.getDatabase();
  const watcher = app.extensionManager.getExtension('github') as GitHubEventExtension;
  const hub = new MessageHub({ defaultSessionId: 'global', timeout: 30000 });
  hub.registerTransport(transport);
  await transport.initialize();
  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', {
    workspacePath: join(run, 'workspace'),
    config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off', queryMode: 'manual' },
  });
  const agent = await app.sessionManager.getSessionAsync(sessionId);
  assert(agent);
  const [left, right] = InMemoryTransport.createLinkedPair();
  await (await agent.getOperationMcpServer()).instance.connect(left);
  await client.connect(right);
  const invoke = async (name: string, input: unknown = {}) => {
    const reply = await client.callTool({ name: 'invoke', arguments: { name, input } });
    const text = (reply.content as { text: string }[])[0].text;
    assert(!reply.isError, `${name}: ${text}`);
    return JSON.parse(text);
  };

  await new ExternalEventExtensionConfigStore(raw).setGlobalConfig('github', {
    source: 'github',
    globallyEnabled: true,
    capabilities: { polling: true, rpcConfig: true },
  });
  const copyTable = 'space_external_event_source_configs';
  const oldCopy = () => raw.prepare(`SELECT * FROM ${copyTable} ORDER BY space_id, source`).all();
  if (spaceOn) {
    raw
      .prepare(
        'INSERT INTO spaces(id,slug,workspace_path,name,created_at,updated_at)VALUES(?,?,?,?,1,1)'
      )
      .run('synthetic-old', 'synthetic-old', join(run, 'old'), 'synthetic-old');
    raw
      .prepare(
        `INSERT INTO ${copyTable}(space_id,source,enabled,settings_json,created_at,updated_at)VALUES(?,?,?,?,1,1)`
      )
      .run('synthetic-old', 'github', 0, '{"pollingIntent":true}');
  }
  const copyBefore = spaceOn ? oldCopy() : [];
  evidence.subscribe = await invoke('event.external.subscribe', { prUrl: PR });
  assert.equal(evidence.subscribe.ok, true);

  const settings = () => ({ enabled: watcher.repo.isSpaceEnabled('sessions') });
  const poll = async () => {
    const log = join(run, 'evidence/requests.jsonl');
    writeFileSync(log, '');
    await watcher.pollOnce();
    return readFileSync(log, 'utf8')
      .split('\n')
      .filter((line) => line.includes('/repos/synthetic/watch/pulls')).length;
  };
  const events = () => 
    raw.prepare('SELECT topic FROM session_external_events ORDER BY rowid').all() as {
      topic: string;
    }[];

  evidence.quietRequests = await poll();
  assert(evidence.quietRequests > 0);
  evidence.quietEvents = events();
  writeFileSync(join(run, 'phase'), 'review');
  watcher.repo.setRepoEnabled('sessions', false);
  evidence.offSettings = settings();
  assert.equal(evidence.offSettings.enabled, false);
  await invoke('event.external.subscribe', { prUrl: PR });
  evidence.offRequests = await poll();
  evidence.offEvents = events();
  assert.equal(evidence.offRequests, 0);
  assert.deepEqual(evidence.offEvents, evidence.quietEvents);

  watcher.repo.setRepoEnabled('sessions', true);
  evidence.onSettings = settings();
  assert.equal(evidence.onSettings.enabled, true);
  evidence.onRequests = await poll();
  evidence.onEvents = events();
  assert(evidence.onRequests > 0);
  const review = 'github/synthetic/watch/pull_request/8.review_submitted';
  const reviews = (rows: { topic: string }[]) => rows.filter((row) => row.topic === review).length;
  assert.equal(reviews(evidence.offEvents), 0);
  assert.equal(reviews(evidence.onEvents), 1);
  const messages = () =>
    raw
      .prepare(
        "SELECT send_status FROM sdk_messages WHERE session_id = ? AND message_type = 'user' AND sdk_message LIKE '%review_submitted%'"
      )
      .all(sessionId);
  for (let attempt = 0; attempt < 50 && messages().length === 0; attempt++) await Bun.sleep(100);
  evidence.messages = messages();
  assert.equal(evidence.messages.length, 1);

  if (spaceOn) assert.deepEqual(oldCopy(), copyBefore);
  else
    assert.equal(
      raw.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(copyTable) ?? null,
      null
    );
  evidence.space = spaceOn ? 'on' : 'off';
  evidence.oldCopyUntouched = spaceOn;
  evidence.pass = true;
} finally {
  globalThis.fetch = network;
  await client.close().catch(() => {});
  await transport.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/session-events-source-off.json'), JSON.stringify(evidence, null, 2));
}
