import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { OxapHubClient } from '../../../packages/daemon/src/lib/oxap/oxap-hub-client.ts';
import { createLocalSocket, readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import {
  answerCodexProbeLocally,
  OXAP_CODEX_MODEL,
  OXAP_CODEX_THINKING,
  oxapCodexProvider,
  publishSyntheticCodexCatalog,
  serveLocalRelease,
} from './oxap-codex-provider.ts';

const [oxap, version] = process.argv.slice(2);
const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const workspace = join(run, 'workspace');
const evidence = join(run, 'evidence');
const codexHome = join(run, 'codex-home');
for (const dir of [workspace, evidence, codexHome]) mkdirSync(dir, { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o700);

const peer = join(run, 'synthetic-codex');
const turns = join(evidence, 'native-turns.jsonl');
const rpcOnly = process.argv.includes('--choices-rpc');
writeFileSync(peer, `#!/usr/bin/python3
import json,sys
overrides={}
if sys.argv[1:] == ['app-server', '--help']:
 print('Usage: codex app-server [OPTIONS]'); sys.exit(0)
def emit(v): print(json.dumps(v), flush=True)
def usage(thread, turn, used):
 b={'totalTokens':used,'inputTokens':used-40,'outputTokens':40,'cachedInputTokens':300,'reasoningOutputTokens':0}
 emit({'method':'thread/tokenUsage/updated','params':{'threadId':thread,'turnId':turn,'tokenUsage':{'last':b,'total':b,'modelContextWindow':128000}}})
for line in sys.stdin:
 call=json.loads(line); method=call.get('method'); params=call.get('params') or {}
 if 'id' not in call or not method: continue
 if method=='initialize': result={'userAgent':'synthetic','codexHome':'synthetic','platformFamily':'unix','platformOs':'macos'}
 elif method=='account/read': result={'account':{'type':'chatgpt'},'requiresOpenaiAuth':True}
 elif method=='model/list': result={'data':[{'id':'gpt-6-luna','model':'gpt-6-luna','isDefault':True}]}
 elif method=='mcpServerStatus/list':
  result={'data':[{'name':'hyperneo-operations','tools':{'verify_lookup':{'name':'verify_lookup','inputSchema':{'type':'object'}}}}]}
 elif method=='skills/list':
  result={'data':[{'cwd':params['cwds'][0],'skills':[{'name':'summarize','description':'Summarize a thread','enabled':False},{'name':'draft','description':'Draft a response','enabled':True,'path':params['cwds'][0]+'/SKILL.md','scope':'repo'}]}]}
 elif method=='config/read': result={'config':{}}
 elif method=='thread/unsubscribe': result={'status':'notSubscribed'}
 elif method=='thread/loaded/list': result={'data':[]}
 elif method in ('thread/start','thread/resume'):
  overrides=params.get('config',{})
  result={'thread':{'id':params.get('threadId','native-thread')},'model':'gpt-6-luna','cwd':params.get('cwd','/'),'approvalPolicy':'on-request','sandbox':{'type':'workspaceWrite','writableRoots':[],'networkAccess':False}}
 elif method=='turn/start': result={'turn':{'id':'turn-'+str(call['id']),'status':'inProgress'}}
 else: result={}
 emit({'id':call['id'],'result':result})
 if method=='turn/start':
  with open(${JSON.stringify(turns)},'a') as log: log.write(json.dumps(overrides)+'\\n')
  thread=params['threadId']; turn=result['turn']['id']
  emit({'method':'turn/started','params':{'threadId':thread,'turn':{'id':turn,'status':'inProgress'}}})
  if 'Compact now' in json.dumps(params):
   item={'id':'compact-'+turn,'type':'contextCompaction'}
   emit({'method':'item/started','params':{'threadId':thread,'turnId':turn,'item':item}})
   emit({'method':'item/completed','params':{'threadId':thread,'turnId':turn,'item':item}})
  else:
   item={'id':'cmd-'+turn,'type':'commandExecution','command':'ls','cwd':'/','status':'inProgress','commandActions':[]}
   emit({'method':'item/started','params':{'threadId':thread,'turnId':turn,'item':item}})
   emit({'method':'item/completed','params':{'threadId':thread,'turnId':turn,'item':{**item,'status':'completed','aggregatedOutput':'README.md','exitCode':0}}})
   usage(thread, turn, 54000)
  emit({'method':'item/agentMessage/delta','params':{'threadId':thread,'turnId':turn,'itemId':'text-'+turn,'delta':'SESSION-INFO-OK'}})
  emit({'method':'turn/completed','params':{'threadId':thread,'turn':{'id':turn,'status':'completed'}}})
`, { mode: 0o700 });

const frames: unknown[] = [];
const submissions: Record<string, unknown>[] = [];
const request = OxapHubClient.prototype.request;
OxapHubClient.prototype.request = function (...args) {
  const [operation, input] = args;
  if (operation === 'submit') {
    submissions.push((input?.request as { payload: Record<string, unknown> }).payload);
    writeFileSync(join(evidence, 'submissions.json'), JSON.stringify(submissions, null, 2));
  }
  return request.apply(this, args);
};
const proto = OxapHubClient.prototype as unknown as { dispatch(frame: unknown): void };
const dispatch = proto.dispatch;
proto.dispatch = function (frame: unknown) {
  frames.push(frame);
  return dispatch.call(this, frame);
};

answerCodexProbeLocally();
serveLocalRelease(oxap, version, join(run, 'release'));
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: workspace }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: createLocalSocket,
});
const root = resolve('packages/web/dist');
const web = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  websocket: createWebSocketHandlers(app.transport, app.sessionManager),
  async fetch(req, server) {
    const refused = await app.guardRequest(req);
    if (refused) return refused;
    const path = new URL(req.url).pathname;
    if (path === '/ws') {
      const device = await app.authenticateUpgrade(req, server.requestIP(req)?.address ?? null);
      if (!device) return new Response('Device pairing required', { status: 401 });
      return server.upgrade(req, { data: { connectionSessionId: 'global', device } })
        ? undefined
        : new Response('Upgrade failed', { status: 500 });
    }
    const file = resolve(root, `.${path}`);
    if (file.startsWith(`${root}/`) && (await Bun.file(file).exists())) return new Response(Bun.file(file));
    return new Response(Bun.file(join(root, 'index.html')));
  },
});

async function screenshot(sessionId: string, name: string, showDetails = false) {
  const { chromium } = createRequire(import.meta.url)('playwright');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
    const base = `http://127.0.0.1:${web.port}`;
    await context.addCookies([{ name: 'hyperneo_device', value: readLocalCredential(), url: base }]);
    const page = await context.newPage();
    await page.goto(`${base}/session/${sessionId}`);
    await page.waitForTimeout(3000);
    const ring = page.locator('[title="Context usage unavailable"], [title="Click for context details"], [title="Context data loading..."]').first();
    const ringTitle = (await ring.count()) ? await ring.getAttribute('title') : null;
    const ringText = (await ring.count()) ? (await ring.innerText()).trim() : null;
    await page.screenshot({ path: join(evidence, `${name}.png`), animations: 'disabled' });
    await page.screenshot({ path: join(evidence, `${name}-status.png`), clip: { x: 280, y: 740, width: 1000, height: 110 }, animations: 'disabled' });
    let mcpPanel: string | null = null;
    let toolsPanel: string | null = null;
    let skillsPanel: string | null = null;
    if (showDetails) {
      await page.getByRole('button', { name: /Session Started/ }).click({ timeout: 10_000 });
      const label = page.getByText('MCP Servers:', { exact: true });
      if (await label.isVisible()) mcpPanel = (await label.locator('..').innerText()).trim();
      const toolHeading = page.getByText('Tools (1):', { exact: true });
      if (await toolHeading.isVisible()) toolsPanel = (await toolHeading.locator('..').innerText()).trim();
      const skillHeading = page.getByText('Skills (2):', { exact: true });
      if (await skillHeading.isVisible()) skillsPanel = (await skillHeading.locator('..').innerText()).trim();
      await page.screenshot({ path: join(evidence, 'session-mcp.png'), animations: 'disabled' });
      assert.equal(await page.getByRole('button', { name: 'Stop using here: summarize' }).count(), 0);
      for (const label of ['hyperneo-operations', 'draft']) {
        await page.getByRole('button', { name: `Stop using here: ${label}`, exact: true }).click();
        await page.getByRole('button', { name: `Use here: ${label}`, exact: true }).waitFor();
      }
      assert.equal(await page.getByText('Saved · applies to the next query', { exact: true }).count(), 2);
      await page.screenshot({ path: join(evidence, 'session-choices.png'), animations: 'disabled' });
    }
    return { ringTitle, ringText, mcpPanel, toolsPanel, skillsPanel };
  } finally {
    await browser.close();
  }
}

async function verify() {
  for (const port of [app.server.port, web.port]) assert(![8399, 8499].includes(port));
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  await hub.request('providers.create', { params: { ...oxapCodexProvider.params, displayName: 'Codex' } });
  assert.deepEqual(
    await hub.request('operation.invoke', {
      name: 'oxap.settings.save',
      input: { providerId: 'anthropic-codex', harness: 'oxap-codex', settings: { executable: peer } },
    }),
    { accepted: true }
  );
  await publishSyntheticCodexCatalog();
  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', {
    workspacePath: workspace,
    title: 'Codex session info',
    harness: 'oxap-codex',
    config: { provider: 'anthropic-codex', model: OXAP_CODEX_MODEL, thinkingLevel: OXAP_CODEX_THINKING, chatDisplayMode: 'full' },
  });
  const contextUpdates: unknown[] = [];
  app.internalEventBus.subscribe('context.updated', (event: { sessionId: string; contextInfo?: unknown }) => {
    if (event.sessionId === sessionId) contextUpdates.push(event.contextInfo);
  }, { subscriberName: 'oxap-session-info-proof' });
  const rows = () => app.db.getSDKMessages(sessionId, 100).messages;
  const afterCreate = {
    rows: rows().length,
    ui: rpcOnly ? null : await screenshot(sessionId, 'after-create'),
  };

  assert(await hub.request('message.send', { sessionId, content: 'List files.' }));
  const deadline = Date.now() + 60_000;
  while (!rows().some((row) => row.type === 'result')) {
    assert(Date.now() < deadline, 'Codex run did not settle');
    await Bun.sleep(100);
  }
  await Bun.sleep(1000);
  const first = JSON.parse(readFileSync(turns, 'utf8').trim());
  assert.deepEqual(first.skills?.config ?? [], [], 'the first turn receives the full skill catalog');
  assert.deepEqual(first.mcp_servers?.['hyperneo-operations']?.disabled_tools ?? [], [], 'the first turn receives the full MCP catalog');
  async function setChoices(selected: boolean) {
    for (const key of ['mcp:hyperneo-operations', 'skill:draft']) {
      const receipt = await hub.request('operation.invoke', {
        name: 'session.tools.setChoice',
        input: { sessionId, key, selected },
      });
      assert.deepEqual(receipt, { ok: true, changed: true, application: 'next_query' }, key);
    }
  }
  async function runTurn(content: string, count: number) {
    assert(await hub.request('message.send', { sessionId, content }));
    const deadline = Date.now() + 60_000;
    while (rows().filter((row) => row.type === 'result').length < count) {
      assert(Date.now() < deadline, 'Codex turn did not settle');
      await Bun.sleep(100);
    }
    return readFileSync(turns, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  }
  async function runRestrictedTurn() {
    const configs = await runTurn('Compact now.', 2);
    assert.equal(configs.length, 2);
    assert.deepEqual(configs[1].mcp_servers['hyperneo-operations'].disabled_tools, ['verify_lookup']);
    assert.deepEqual(configs[1].skills.config, [{ name: 'draft', enabled: false }]);
    console.log('PASS: first turn unrestricted; second turn excludes one MCP tool and one skill.');
  }
  async function restoreCatalog() {
    await setChoices(true);
    const configs = await runTurn('List files again.', 3);
    assert.equal(configs.length, 3);
    assert.deepEqual(configs[2].skills?.config ?? [], []);
    assert.deepEqual(configs[2].mcp_servers?.['hyperneo-operations']?.disabled_tools ?? [], []);
    for (const field of ['tool_choice', 'skill_choice', 'allow_degraded_features']) {
      assert(!Object.hasOwn(submissions[2], field), `unrestricted submit includes ${field}`);
    }
    console.log('PASS: restoring both choices sends a plain submit and restores the native catalog.');
  }
  if (rpcOnly) {
    await setChoices(false);
    await runRestrictedTurn();
    return restoreCatalog();
  }
  const init = rows().find((row) => row.type === 'system' && row.subtype === 'init') as Record<string, unknown> | undefined;
  const result = rows().find((row) => row.type === 'result') as Record<string, unknown> | undefined;
  const toolUses = rows().flatMap((row) =>
    row.type === 'assistant' ? row.message.content.filter((part: { type: string }) => part.type === 'tool_use') : []
  );
  const envelopes = frames
    .map((frame) => (frame as { data?: { envelope?: { type?: string; run_id?: string; payload?: unknown } } }).data?.envelope)
    .filter(Boolean);
  const stateUpdates = envelopes.filter((envelope) => envelope?.type === 'session.state.updated');
  const metadata = app.db.getSession(sessionId)?.metadata;
  const observed = {
    oxap: version,
    afterCreate,
    hubEventTypes: [...new Set(envelopes.map((envelope) => envelope?.type))],
    hubStateUpdates: stateUpdates,
    hubRunCompletedUsage: envelopes.find((envelope) => envelope?.type === 'run.completed')?.payload,
    initRow: init && { model: init.model, tools: init.tools, mcp_servers: init.mcp_servers, oxap: init.oxap },
    toolUseRows: toolUses.length,
    resultUsage: result?.usage,
    sessionMetadata: metadata && {
      inputTokens: metadata.inputTokens,
      outputTokens: metadata.outputTokens,
      totalTokens: metadata.totalTokens,
      toolCallCount: metadata.toolCallCount,
    },
    contextUpdates,
    afterTurnUi: await screenshot(sessionId, 'after-turn', true),
  };
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify(observed, null, 2));
  writeFileSync(join(evidence, 'hub-frames.json'), JSON.stringify(frames, null, 2));
  console.log(JSON.stringify(observed, null, 2));
  assert.match(observed.afterTurnUi.mcpPanel ?? '', /MCP Servers: hyperneo-operations/);
  console.log('The session details show 1 MCP server: hyperneo-operations.');
  assert.match(observed.afterTurnUi.toolsPanel ?? '', /mcp\.hyperneo-operations\.verify_lookup/);
  assert.match(observed.afterTurnUi.toolsPanel ?? '', /Partial list: MCP tools only/);
  assert.match(observed.afterTurnUi.skillsPanel ?? '', /summarize.*Disabled/);
  assert.match(observed.afterTurnUi.skillsPanel ?? '', /Summarize a thread/);
  console.log('The session details show 1 partial catalog tool and 1 disabled skill with its description.');
  assert.equal(observed.toolUseRows, 1, 'the tool call is shown');
  assert.equal(observed.sessionMetadata?.totalTokens, 54000, 'run usage reaches the session');
  const latest = contextUpdates.at(-1) as { totalUsed?: number; totalCapacity?: number } | undefined;
  assert.deepEqual([latest?.totalUsed, latest?.totalCapacity], [54000, 128000], 'context usage reaches the session');
  assert.equal(observed.afterTurnUi.ringTitle, 'Click for context details');
  assert.equal(observed.afterTurnUi.ringText, '42');
  console.log('Context ring shows 42% (54,000 of 128,000 tokens) after one Codex turn.');
  await runRestrictedTurn();
  await Bun.sleep(1000);
  const cleared = contextUpdates.at(-1) as { totalCapacity?: number } | undefined;
  assert.equal(cleared?.totalCapacity, 0, 'a compaction without a new sample clears the context reading');
  const afterCompaction = await screenshot(sessionId, 'after-compaction');
  writeFileSync(join(evidence, 'after-compaction.json'), JSON.stringify({ contextUpdates: contextUpdates.length, afterCompaction }, null, 2));
  assert.equal(afterCompaction.ringTitle, 'Context usage unavailable');
  console.log('After a compaction without a new sample the ring shows unavailable, not the old 42%.');
  await restoreCatalog();
}

try {
  await verify();
} finally {
  await web.stop(true);
  await transport.close();
  await app.cleanup();
}
