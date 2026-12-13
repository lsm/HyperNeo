import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { publishSyntheticCodexCatalog, answerCodexProbeLocally, OXAP_CODEX_MODEL, OXAP_CODEX_THINKING, oxapCodexProvider, serveLocalRelease } from './oxap-codex-provider.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { checkOxapBinary } from '../../../packages/daemon/src/lib/oxap/oxap-binary.ts';
import { releaseName } from '../../../packages/daemon/src/lib/oxap/oxap-install.ts';
import { readHubOptions } from '../../../packages/daemon/src/lib/oxap/oxap-settings.ts';
import { OXAP_ENVELOPE } from '../../../packages/daemon/src/lib/oxap/oxap-hub-codec.ts';
import { OxapHubRequestError } from '../../../packages/daemon/src/lib/oxap/oxap-hub-client.ts';
import { decideReopenFailure } from '../../../packages/daemon/src/lib/oxap/oxap-session-open.ts';
import { getSdkStartupGate } from '../../../packages/daemon/src/lib/agent/sdk-startup-gate.ts';
import { AnthropicToCodexBridgeProvider } from '../../../packages/daemon/src/lib/providers/anthropic-to-codex-bridge-provider.ts';
import { getProviderRegistry } from '../../../packages/daemon/src/lib/providers/registry.ts';
import { deliverAgentMessageToTarget, type AgentMessageDeliveryDeps } from '../../../packages/daemon/src/lib/messaging/delivery-pipeline.ts';
import { createLocalSocket, readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { type LiveQueryDeltaEvent, type LiveQuerySnapshotEvent, MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { SDKMessage } from '../../../packages/shared/src/sdk';
import { resolveNeoEntry } from '../../../packages/shared/src/web-entry.ts';

const [binary, version, sha256, mode, ...args] = process.argv.slice(2);
const run = resolve(args.pop()!);
const useNativeRelay = mode === 'no-replay' || mode === 'codex-turn-controls';
const livePeer = useNativeRelay ? undefined : args[0];
const [nativeCodex, suppliedHome] = useNativeRelay ? args : [];
if (mode === 'codex-turn-controls') assert(nativeCodex);
const nativeHome = mode === 'codex-turn-controls' ? join(run, 'fixture') : suppliedHome;
if (nativeCodex || nativeHome) {
  assert(nativeCodex && isAbsolute(nativeCodex));
  assert(nativeHome && isAbsolute(nativeHome) && nativeHome !== join(run, 'home'));
}
if (mode === 'no-replay') {
  process.env.HYPERNEO_HUMAN_SEND_SILENCE_MS = '250';
  process.env.HYPERNEO_SDK_STREAM_SILENCE_TIMEOUT_MS = '1500';
}
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.deepEqual(await checkOxapBinary(binary, { version, sha256 }), { ok: true });
for (const name of ['workspace-a', 'workspace-b', 'codex-home', 'evidence']) {
  mkdirSync(join(run, name), { recursive: true });
}
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o700);
const peer = join(run, 'synthetic-codex');
writeFileSync(peer, `#!/usr/bin/python3
import json,os,sys,time,threading
if sys.argv[1:] == ['app-server', '--help']:
 print('Usage: codex app-server [OPTIONS]')
 sys.exit(0)
log=os.path.join(os.environ['CODEX_HOME'],'calls.jsonl')
marker=os.path.join(os.environ['CODEX_HOME'],'fail-first')
if os.path.exists(marker):
 os.unlink(marker)
 sys.exit(23)
def emit(value): print(json.dumps(value),flush=True)
def crash_login():
 while not os.path.exists(os.path.join(os.environ['CODEX_HOME'],'crash-login')): time.sleep(0.01)
 os._exit(23)
def finish_login():
 while not os.path.exists(os.path.join(os.environ['CODEX_HOME'],'finish-login')): time.sleep(0.01)
 emit({'method':'account/login/completed','params':{'loginId':'wrong-login','success':True,'error':None}})
 open(os.path.join(os.environ['CODEX_HOME'],'signed-in'),'w').close()
 emit({'method':'account/login/completed','params':{'loginId':'synthetic-login','success':True,'error':None}})
for line in sys.stdin:
 request=json.loads(line)
 with open(log,'a') as output: output.write(json.dumps({'cwd':os.getcwd(),'codexHome':os.environ.get('CODEX_HOME'),'pid':os.getpid(),'request':request})+'\\n')
 method=request.get('method')
 if 'id' not in request or not method: continue
 if method=='account/login/start' and ${mode === 'login-start-failure' ? 'True' : 'False'}:
  emit({'id':request['id'],'error':{'code':-32601,'message':'Device login unavailable'}})
  continue
 if method=='initialize': result={'userAgent':'synthetic','codexHome':'synthetic','platformFamily':'unix','platformOs':'synthetic'}
 elif method=='account/read': result={'account':None if ${['login-device', 'login-crash', 'login-start-failure'].includes(mode) ? 'True' : 'False'} and not os.path.exists(os.path.join(os.environ['CODEX_HOME'],'signed-in')) else {'type':'chatgpt'},'requiresOpenaiAuth':True}
 elif method=='account/login/start': result={'type':'chatgptDeviceCode','loginId':'synthetic-login','verificationUrl':'https://example.com/device','userCode':'SYNTHETIC'}
 elif method in ['thread/start','thread/resume']:
  name=os.path.basename(os.getcwd())
  countfile=os.path.join(os.environ['CODEX_HOME'],'thread-count-'+name)
  if method=='thread/start':
   count=int(open(countfile).read())+1 if os.path.exists(countfile) else 1
   with open(countfile,'w') as counter: counter.write(str(count))
   thread='native-'+name+('-'+str(count) if count>1 else '')
  else: thread=request['params']['threadId']
  result={'thread':{'id':thread},'model':'synthetic-model','cwd':os.getcwd(),'approvalPolicy':'on-request','sandbox':{'type':'workspaceWrite','writableRoots':[],'networkAccess':False}}
 elif method=='turn/start': result={'turn':{'id':'turn-'+str(request['id']),'status':'inProgress'}}
 else: result={}
 if method=='turn/start' and 'Synthetic gated admission' in json.dumps(request):
  open(os.path.join(os.environ['CODEX_HOME'],'admission-waiting'),'w').close()
  while not os.path.exists(os.path.join(os.environ['CODEX_HOME'],'admission-release')): time.sleep(0.01)
 if method=='turn/start' and 'Synthetic crash during admission' in json.dumps(request): sys.exit(23)
 emit({'id':request['id'],'result':result})
 if method=='account/login/start':
  if ${mode === 'login-crash' ? 'True' : 'False'} and not os.path.exists(os.path.join(os.environ['CODEX_HOME'],'crashed')):
   open(os.path.join(os.environ['CODEX_HOME'],'crashed'),'w').close()
   threading.Thread(target=crash_login,daemon=True).start()
  else: threading.Thread(target=finish_login,daemon=True).start()
 if method=='turn/start':
  if 'Synthetic native crash' in json.dumps(request): sys.exit(23)
  if 'Synthetic gated admission' in json.dumps(request):
   open(os.path.join(os.environ['CODEX_HOME'],'terminal-waiting'),'w').close()
   while not os.path.exists(os.path.join(os.environ['CODEX_HOME'],'terminal-release')): time.sleep(0.01)
  if 'Synthetic hold for crash' in json.dumps(request): continue
  thread=request['params']['threadId']; turn=result['turn']['id']
  emit({'method':'turn/started','params':{'threadId':thread,'turn':{'id':turn,'status':'inProgress'}}})
  if 'Synthetic free text question' in json.dumps(request):
   emit({'id':900,'method':'item/tool/requestUserInput','params':{'threadId':thread,'turnId':turn,'itemId':'synthetic-question','questions':[{'id':'explain','question':'Explain?','options':None}]}})
   continue
  for index in range(${['recovery-claim', 'recovery-web', 'recovery', 'recovery-empty'].includes(mode) ? 1 : 96}):
   emit({'method':'item/agentMessage/delta','params':{'threadId':thread,'turnId':turn,'itemId':'text-'+turn,'delta':'synthetic reply' if index==0 else '.'}})
  if 'Synthetic turn while switching models' in json.dumps(request):
   while not os.path.exists(os.path.join(os.environ['CODEX_HOME'],'finish-switch-turn')): time.sleep(0.01)
  emit({'method':'turn/completed','params':{'threadId':thread,'turn':{'id':turn,'status':'completed'}}})
 if method=='turn/interrupt':
  emit({'method':'turn/completed','params':{'threadId':request['params']['threadId'],'turn':{'id':request['params']['turnId'],'status':'interrupted'}}})
open(os.path.join(os.environ['CODEX_HOME'],'closed-'+str(os.getpid())),'w').close()
`);
chmodSync(peer, 0o700);
if (mode === 'codex-turn-controls') {
  const fixture = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== '/v1/responses') return new Response(null, { status: 404 });
      const { input } = await request.json();
      const prompt = JSON.stringify(input.at(-1));
      if (prompt.includes('/compact')) writeFileSync(join(run, 'literal-command'), '');
      if (prompt.includes('TURN-CONTROLS-FIRST')) {
        const name = 'exec_command';
        const args = { cmd: 'sleep 6 && echo TOOL-DONE', yield_time_ms: 10000 };
        const item = { type: 'function_call', name, arguments: JSON.stringify(args), call_id: 'call_1', id: 'fc_1', status: 'completed' };
        const events = [
          { type: 'response.created', response: { id: 'resp_tool' } },
          { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id: 'resp_tool', status: 'completed', output: [item] } },
        ];
        return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } });
      }
      const output = input.findIndex(item => item.type === 'function_call_output' && item.call_id === 'call_1' && item.output.includes('TOOL-DONE'));
      const guidance = input.findIndex(item => item.role === 'user' && JSON.stringify(item).includes('CHANGE-REPLY'));
      const queueCheck = prompt.includes('QUEUE-CHECK');
      if (queueCheck) await waitFor(() => existsSync(join(run, 'release-response')), 'browser queued follow-up');
      const text = queueCheck ? 'QUEUE-CHECK' : prompt.includes('TURN-CONTROLS-NEXT') ? 'TURN-CONTROLS-NEXT'
        : output >= 0 && guidance === output + 1 ? 'STEERED' : 'ORIGINAL';
      console.log('Loopback response', { output, guidance, text });
      const id = crypto.randomUUID();
      const item = { id, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
      const response = { id: crypto.randomUUID(), status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
      const events = [
        { type: 'response.created', response: { id: response.id } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
        { type: 'response.output_text.delta', output_index: 0, item_id: id, content_index: 0, delta: text },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response },
      ];
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  fixture.unref();
  mkdirSync(join(nativeHome!, '.codex'), { recursive: true });
  writeFileSync(join(nativeHome!, '.codex/config.toml'), `model_provider = "fixture"
[model_providers.fixture]
name = "Loopback"
base_url = "http://127.0.0.1:${fixture.port}/v1"
wire_api = "responses"
`);
}
if (nativeCodex) {
  writeFileSync(peer, `#!/usr/bin/python3
import json, os, subprocess, sys

os.environ['HOME'] = ${JSON.stringify(nativeHome)}
os.environ['CODEX_HOME'] = os.path.join(os.environ['HOME'], '.codex')
with subprocess.Popen([${JSON.stringify(nativeCodex)}, *sys.argv[1:]], stdin=subprocess.PIPE) as child:
    if 'app-server' in sys.argv[1:] and '--help' not in sys.argv:
        try:
            for line in sys.stdin.buffer:
                method = json.loads(line).get('method')
                if ${mode === 'codex-turn-controls' ? 'True' : 'False'} and method == 'account/read':
                    print(json.dumps({'id':json.loads(line)['id'],'result':{'account':{'type':'chatgpt'},'requiresOpenaiAuth':True}}),flush=True)
                    continue
                if method in ('thread/start', 'thread/resume', 'turn/start', 'turn/steer', 'thread/compact/start'):
                    with open(${JSON.stringify(join(run, 'codex-home/calls.jsonl'))}, 'a') as output:
                        output.write(json.dumps({'request': {'method': method}}) + '\\n')
                child.stdin.write(line)
                child.stdin.flush()
        except BrokenPipeError:
            pass
    child.stdin.close()
    sys.exit(child.wait())
`);
}
if (mode === 'retry') writeFileSync(join(run, 'codex-home/fail-first'), 'synthetic');
assert(!livePeer || mode === 'folderless' || mode === 'model-switch');
process.env.CODEX_HOME = join(run, 'codex-home');
process.env.CODEX_CLI_PATH = livePeer ?? (mode === 'login-device' ? join(run, 'missing-codex') : peer);
assert.equal(version, releaseName(), 'supply the pinned OXAP release binary for this platform');
const stateDirectory = join(run, 'data', 'oap');
let releaseRequests: string[] = [];
const config = getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace-a') });
const liveHub = (current: NonNullable<typeof app>) => current.oxapEngine.getHub(() => readHubOptions(current.oxapSettings));
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;
let releaseResult: (() => void) | undefined;
const wrongCli = '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "oxap 1.0"; exit 0; fi\nprintf "\\nunknown argument: app-server\\nusage: oxap\\n" >&2\nexit 2\n';
const wrongPath = join(run, 'wrong-cli');
const evidence: Record<string, unknown> = { synthetic: !nativeCodex && !livePeer, mode, binaryVersion: version, binarySha256: sha256 };
const calls = () => existsSync(join(run, 'codex-home/calls.jsonl'))
  ? readFileSync(join(run, 'codex-home/calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { cwd: string; codexHome?: string; pid: number; request: { method?: string; params?: { cwd?: string; approvalPolicy?: string; sandbox?: string; developerInstructions?: string; capabilities?: { experimentalApi?: boolean } } } })
  : [];
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert(Date.now() < deadline, `timed out: ${label}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}
async function verifyInBrowser(
  currentApp: NonNullable<typeof app>,
  target:
    | { sessionId: string; text: string; assistantUuid?: string }
    | { executable: string; replacement: string }
    | { cliPath: { detected: string; wrongPath: string } | { sessions: Record<string, string>; executable: string } }
): Promise<void> {
  assert(process.env.VERIFY_BROWSER);
  const root = resolve('packages/web/dist');
  assert(existsSync(join(root, 'index.html')), 'build the web bundle before the browser proof');
  const web = Bun.serve({ hostname: '127.0.0.1', port: 0,
    websocket: createWebSocketHandlers(currentApp.transport, currentApp.sessionManager),
    async fetch(req, server) {
      const refused = await currentApp.guardRequest(req);
      if (refused) return refused;
      const path = new URL(req.url).pathname;
      if (path === '/ws') {
        const device = await currentApp.authenticateUpgrade(req, server.requestIP(req)?.address ?? null);
        if (!device) return new Response('Device pairing required', { status: 401 });
        if (server.upgrade(req, { data: { connectionSessionId: 'global', device } })) return;
        return new Response('Upgrade failed', { status: 500 });
      }
      const file = resolve(root, `.${path}`);
      if (file.startsWith(`${root}/`) && await Bun.file(file).exists()) return new Response(Bun.file(file));
      const neo = resolveNeoEntry(new URL(req.url));
      if (neo?.kind === 'redirect') return Response.redirect(new URL(neo.location, req.url));
      return new Response(Bun.file(`${root}${neo?.kind === 'entry' ? neo.path : '/index.html'}`));
    },
  });
  assert.notEqual(web.port, 8399);
  assert.notEqual(web.port, 8499);
  try {
    if ('cliPath' in target) {
      const browser = Bun.spawn([
        'node', '.claude/skills/verify/oxap-cli-path-web.mjs',
        String(web.port), run, JSON.stringify(target.cliPath),
      ], { stdin: new Blob([readLocalCredential()]), stdout: 'inherit', stderr: 'inherit' });
      assert.equal(await browser.exited, 0, 'The CLI path browser journey failed');
      return;
    }
    if (mode === 'codex-turn-controls' && 'sessionId' in target) {
      const browser = Bun.spawn([
        'node', '.claude/skills/verify/oxap-codex-turn-controls-web.mjs',
        String(web.port), target.sessionId, run,
      ], { stdin: new Blob([readLocalCredential()]), stdout: 'inherit', stderr: 'inherit' });
      const exit = await browser.exited;
      console.log('Native methods:', calls().map(({ request }) => request.method));
      assert.equal(exit, 0, 'The Codex composer browser journey failed');
      return;
    }
    if (mode === 'image-wording' && 'sessionId' in target) {
      const browser = Bun.spawn([
        'node', '.claude/skills/verify/oxap-image-wording-web.mjs',
        String(web.port), target.sessionId, run,
      ], { stdin: new Blob([readLocalCredential()]), stdout: 'inherit', stderr: 'inherit' });
      assert.equal(await browser.exited, 0, 'The image wording browser journey failed');
      return;
    }
    if ('executable' in target) {
      const browser = Bun.spawn([
        'node', '.claude/skills/verify/oxap-retained-executable-web.mjs',
        String(web.port), target.executable, target.replacement, run,
      ], { stdin: new Blob([readLocalCredential()]), stdout: 'inherit', stderr: 'inherit' });
      assert.equal(await browser.exited, 0, 'The retained executable browser journey failed');
      Object.assign(evidence, { editedExecutableWithSdkDefault: true });
      return;
    }
    const { chromium } = createRequire(import.meta.url)('playwright');
    const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
      const base = `http://127.0.0.1:${web.port}`;
      await context.route('**/*', (route: { request(): { url(): string }; continue(): void; abort(): void }) => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
      await context.addCookies([{ name: 'hyperneo_device', value: readLocalCredential(), url: base }]);
      const page = await context.newPage();
      const { sessionId, text, assistantUuid } = target;
      await page.goto(`${base}/session/${sessionId}`);
      const notice = page.getByText(text, { exact: true }).last();
      try {
        await notice.waitFor({ timeout: 20000 });
      } catch (error) {
        writeFileSync(join(run, 'evidence/oap-browser.txt'), await page.locator('body').innerText());
        await page.screenshot({ path: join(run, 'evidence/oap-browser-failure.png'), animations: 'disabled' });
        throw error;
      }
      await notice.scrollIntoViewIfNeeded();
      if (assistantUuid) {
        const bubble = page.locator(`[data-message-uuid="${assistantUuid}"]`);
        assert.equal(await bubble.count(), 1);
        assert((await bubble.innerText()).includes(text));
        assert.equal(await page.getByText(text, { exact: true }).count(), 1);
      }
      await page.screenshot({ path: join(run, `evidence/${assistantUuid ? 'oap-coalesced' : 'oap-reopen'}-session.png`), animations: 'disabled' });
      await page.goto(`${base}/neo`);
      await page.locator('.neo-shell').waitFor({ timeout: 20000 });
      await page.screenshot({ path: join(run, 'evidence/oap-reopen-neo.png'), animations: 'disabled' });
      Object.assign(evidence, { browserPort: web.port, ...(mode === 'recovery-claim' ? { visibleUserMessageRendered: true } : { visibleNoticeRendered: true }), ...(assistantUuid ? { assistantBubbleCount: 1 } : {}) });
      await context.close();
    } finally { await browser.close(); }
  } finally { await web.stop(true); }
}
try {
  answerCodexProbeLocally();
  releaseRequests = serveLocalRelease(binary, version, join(run, 'release'));
  app = await createDaemonApp({ config: { ...config, disableWorktrees: true, disableGoalProcessing: true }, verbose: false });
  assert.notEqual(app.server.port, 8399);
  assert.notEqual(app.server.port, 8499);
  const gate = getSdkStartupGate();
  const acquire = gate.acquire.bind(gate);
  let gateCalls = 0;
  gate.acquire = (...args) => { gateCalls++; return acquire(...args); };
  const errors: string[] = [];
  const observeErrors = (daemon: NonNullable<typeof app>) => {
    daemon.internalEventBus.subscribe('session.errorObserved', ({ details }) => {
      const error = details as { userMessage?: string } | undefined;
      if (error?.userMessage) errors.push(error.userMessage);
    }, { subscriberName: 'oap-workspace-wire-proof' });
  };
  observeErrors(app);
  let hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: createLocalSocket });
  hub.registerTransport(transport);
  await transport.initialize();
  if (mode === 'cli-path-web') {
    writeFileSync(wrongPath, wrongCli, { mode: 0o700 });
    await hub.request('providers.create', { ...oxapCodexProvider, params: { ...oxapCodexProvider.params, configJson: '{}' } });
    await verifyInBrowser(app, { cliPath: { detected: peer, wrongPath } });
  } else if (mode === 'settings-restart-web' || mode === 'image-wording' || nativeCodex) {
    await hub.request('providers.create', { params: oxapCodexProvider.params });
  } else {
    await hub.request('providers.create', { params: { providerId: 'anthropic', displayName: 'Synthetic provider', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 }, credentials: { apiKey: 'sk-devproxy-test-key' } });
    await hub.request('providers.create', oxapCodexProvider);
  }
  const saved = await hub.request('operation.invoke', { name: 'oxap.settings.save', input: { providerId: 'anthropic-codex', harness: 'oxap-codex', settings: { executable: livePeer ?? peer } } });
  assert.deepEqual(saved, { accepted: true });
  const installed = app.settingsManager.getGlobalSettings().oxapHub;
  assert.deepEqual(installed && { version: installed.version, sha256: installed.sha256 }, { version, sha256 });
  assert.deepEqual(releaseRequests, ['SHA256SUMS.txt', `${version}.tar.gz`]);
  Object.assign(evidence, { installedFromRelease: true, installedVersion: installed?.version, providerConfig: JSON.parse(app.db.providers.getProviderByProviderId('anthropic-codex')?.configJson ?? '{}') });
  if (mode === 'bad-pin') app.settingsManager.updateGlobalSettings({ oxapHub: { ...installed!, sha256: '0'.repeat(64) } });
  if (mode === 'codex-turn-controls') await publishSyntheticCodexCatalog();
  const makeSession = async (workspace?: string) => hub.request<{ sessionId: string }>('session.create', { workspacePath: workspace && join(run, workspace), title: 'Synthetic OAP workspace', config: { model: OXAP_CODEX_MODEL, provider: 'anthropic-codex', thinkingLevel: OXAP_CODEX_THINKING } });
  const { sessionId: firstId } = await makeSession(mode === 'folderless' ? undefined : 'workspace-a');
  const first = app.sessionManager.getSession(firstId);
  assert(first);
  if (mode === 'cli-path' || mode === 'cli-path-web') {
    const repaired = join(run, 'repaired-codex');
    copyFileSync(peer, repaired);
    const sessions = mode === 'cli-path-web' ? {
      desktop: (await makeSession('workspace-a')).sessionId,
      phone: (await makeSession('workspace-a')).sessionId,
    } : undefined;
    writeFileSync(peer, wrongCli);
    await hub.request('message.send', { sessionId: firstId, content: 'Send with a previously saved wrong CLI' });
    await waitFor(() => errors.length > 0, 'launch failure in chat');
    Object.assign(evidence, { launchError: errors[0] });
    assert(errors[0].includes(peer), errors[0]);
    assert(errors[0].includes('unknown argument: app-server'), errors[0]);
    assert(errors[0].includes('Settings'), errors[0]);
    assert(!errors[0].includes('usage: oxap'), errors[0]);
    writeFileSync(wrongPath, wrongCli, { mode: 0o700 });
    const result = await hub.request<{ accepted: boolean; reason?: string }>('operation.invoke', {
      name: 'oxap.settings.save',
      input: { providerId: 'anthropic-codex', harness: 'oxap-codex', settings: { executable: wrongPath } },
    });
    assert.equal(result.accepted, false);
    assert(result.reason?.includes(wrongPath));
    if (sessions) await verifyInBrowser(app, { cliPath: { sessions, executable: peer } });
    const failedDelivery = async (sessionId: string) => {
      await waitFor(() => app!.db.getUserMessagesByStatus(sessionId, 'failed').total === 1, 'message failed without retry');
      const [message] = app!.db.getUserMessagesByStatus(sessionId, 'failed').messages;
      const jobs = app!.jobQueue.listJobs({ queue: 'message_delivery' }).filter(
        (job) => job.payload.sessionId === sessionId && job.payload.messageUuid === message.uuid
      );
      assert.equal(jobs.filter(({ status }) => status === 'dead').length, 1);
      assert(jobs.every(({ status, retryCount }) =>
        retryCount === 0 && (status === 'dead' || status === 'completed')
      ));
      return message;
    };
    const failed = await failedDelivery(firstId);
    if (sessions) {
      for (const sessionId of Object.values(sessions)) await failedDelivery(sessionId);
    }
    const usageFailureCount = sessions ? 3 : 1;
    await waitFor(() => errors.length >= usageFailureCount, 'one startup diagnostic per send');
    assert.deepEqual(errors, Array(usageFailureCount).fill(errors[0]));
    const missing = await makeSession('workspace-b');
    unlinkSync(peer);
    const previousErrors = errors.length;
    await hub.request('message.send', { sessionId: missing.sessionId, content: 'Send with a removed CLI' });
    await failedDelivery(missing.sessionId);
    await waitFor(() => errors.length > previousErrors, 'removed CLI diagnostic');
    assert.equal(errors.length, previousErrors + 1);
    assert(errors.at(-1)?.includes(peer));
    assert(errors.at(-1)?.includes('Settings'));
    await waitFor(() => !first.queryPromise, 'failed query stopped');
    assert.deepEqual(await hub.request('operation.invoke', {
      name: 'oxap.settings.save',
      input: { providerId: 'anthropic-codex', harness: 'oxap-codex', settings: { executable: repaired } },
    }), { accepted: true });
    const retry = await hub.request<{ retried: boolean }>('session.messages.retry', {
      sessionId: firstId, messageDbId: failed.dbId,
    });
    assert.equal(retry.retried, true);
    await waitFor(() => app!.db.getSDKMessages(firstId).messages.some((message) => message.type === 'result' && !message.is_error), 'reply in repaired chat');
    assert.equal(errors.length, previousErrors + 1);
    Object.assign(evidence, { port: app.server.port, refusedWrongCli: true, automaticRetries: 0, manualRetryReplied: true, browserViewports: sessions ? 2 : 0, pass: true });
    console.log(`Verified ${usageFailureCount + 1} terminal deliveries with zero automatic retries and 1 successful manual retry after repair.`);
  } else if (mode === 'codex-turn-controls') {
    const speech = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        const audio = await request.arrayBuffer();
        assert(audio.byteLength > 0);
        return Response.json({ text: 'spoken instructions' });
      },
    });
    try {
      await hub.request('settings.global.update', {
        updates: { voice: { enabled: true, mode: 'batch', model: 'fixture', allowPrivateNetwork: true, endpoint: `http://127.0.0.1:${speech.port}/asr` } },
      });
      await verifyInBrowser(app, { sessionId: firstId, text: '' });
    } finally {
      await speech.stop(true);
    }
    const methods = calls().map(({ request }) => request.method);
    const nativeTurns = methods.filter((method) => method === 'turn/start').length;
    assert(!existsSync(join(run, 'literal-command')), 'Sent /compact to the model');
    assert.equal(nativeTurns, 3);
    assert.equal(methods.filter(method => method === 'turn/steer').length, 1);
    assert.equal(methods.filter(method => method === 'thread/compact/start').length, 1);
    Object.assign(evidence, { nativeTurns, pass: true });
  } else if (mode === 'image-wording') {
    await verifyInBrowser(app, { sessionId: firstId, text: '' });
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 0);
    Object.assign(evidence, { nativeTurns: 0, pass: true });
  } else if (mode === 'login-device') {
    const { sessionId: secondId } = await makeSession('workspace-b');
    await Promise.all([
      hub.request('message.send', { sessionId: firstId, content: 'Synthetic sign in' }),
      hub.request('message.send', { sessionId: secondId, content: 'Synthetic concurrent sign in' }),
    ]);
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.some((row) => row.type === 'auth_status' && row.isAuthenticating), 'device sign-in card');
    const messages = app.db.getSDKMessages(firstId, 1000).messages;
    const card = messages.find((row) => row.type === 'auth_status' && row.isAuthenticating);
    assert(card && card.type === 'auth_status');
    assert.deepEqual(card.output, ['Open https://example.com/device', 'Enter code SYNTHETIC']);
    await waitFor(() => app!.db.getSDKMessages(secondId, 1000).messages.some((row) => row.type === 'auth_status' && row.isAuthenticating), 'second device sign-in card');
    const secondCard = app.db.getSDKMessages(secondId, 1000).messages.find((row) => row.type === 'auth_status' && row.isAuthenticating);
    assert(secondCard && secondCard.type === 'auth_status');
    assert.deepEqual(secondCard.output, card.output);
    assert.equal(calls().filter((call) => call.request.method === 'account/read').length, 2);
    assert.equal(calls().filter((call) => call.request.method === 'account/login/start').length, 1);
    assert.equal(calls().filter((call) => call.request.method === 'thread/start').length, 0);
    const owner = calls().find((call) => call.request.method === 'account/login/start')!.pid;
    const joining = calls().find((call) => call.request.method === 'account/read' && call.pid !== owner);
    assert(joining);
    await waitFor(() => existsSync(join(run, `codex-home/closed-${joining.pid}`)), 'joining app-server closes while login is pending');
    assert(!existsSync(join(run, `codex-home/closed-${owner}`)));
    writeFileSync(join(run, 'codex-home/finish-login'), 'synthetic');
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.some((row) => row.type === 'auth_status' && !row.isAuthenticating), 'device sign-in completion');
    await waitFor(() => calls().filter((call) => call.request.method === 'thread/start').length === 2, 'both threads open after sign-in');
    for (const sessionId of [firstId, secondId]) {
      const cards = app.db.getSDKMessages(sessionId, 1000).messages.filter((row) => row.type === 'auth_status');
      assert.equal(cards.length, 1);
      assert(cards[0] && cards[0].type === 'auth_status' && !cards[0].isAuthenticating);
    }
    Object.assign(evidence, { deviceCodeShown: true, threadNotOpened: true, loginCompleted: true, pass: true });
  } else if (mode === 'login-start-failure') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic sign in failure' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.some((row) => row.type === 'auth_status' && !row.isAuthenticating && row.error?.includes('Device login unavailable')), 'device sign-in start failure card');
    await waitFor(() => errors.includes('Codex is not signed in. Sign in, then send again.'), 'device sign-in start failure');
    assert.equal(calls().filter((call) => call.request.method === 'thread/start').length, 0);
    Object.assign(evidence, { failureCard: true, openRefused: true, pass: true });
  } else if (mode === 'login-crash') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic sign in before crash' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.some((row) => row.type === 'auth_status' && row.isAuthenticating), 'device sign-in before crash');
    writeFileSync(join(run, 'codex-home/crash-login'), 'synthetic');
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.some((row) => row.type === 'auth_status' && !row.isAuthenticating && row.error), 'device sign-in failure after crash');
    const { sessionId: secondId } = await makeSession('workspace-b');
    await hub.request('message.send', { sessionId: secondId, content: 'Synthetic sign in after crash' });
    await waitFor(() => calls().filter((call) => call.request.method === 'account/login/start').length === 2, 'new login after crash');
    await waitFor(() => app!.db.getSDKMessages(secondId, 1000).messages.some((row) => row.type === 'auth_status' && row.isAuthenticating), 'new device sign-in card');
    writeFileSync(join(run, 'codex-home/finish-login'), 'synthetic');
    await waitFor(() => calls().some((call) => call.request.method === 'thread/start'), 'thread opens after retry');
    Object.assign(evidence, { crashReported: true, retryOpened: true, pass: true });
  } else if (['settings-restart', 'settings-restart-web'].includes(mode)) {
    const turn = async (content: string, count: number) => {
      await hub.request('message.send', { sessionId: firstId, content });
      await waitFor(() => {
        assert.deepEqual(errors, []);
        return app!.db.getSDKMessages(firstId, 1000).messages.filter((row) => row.type === 'result').length === count && !first.queryPromise;
      }, content);
    };
    await turn('Synthetic turn before resave', 1);
    const before = await liveHub(app);
    const servedConfig = () => JSON.parse(readFileSync(join(stateDirectory, 'oap-serve.json'), 'utf8')).agent as { adapters: Record<string, { executable?: string; environment?: string[] }> };
    assert.equal(servedConfig().adapters['anthropic-codex']?.executable, peer);
    assert.deepEqual(servedConfig().adapters['anthropic-codex']?.environment, ['HOME', 'CODEX_HOME']);
    assert(!readFileSync(join(stateDirectory, 'oap-serve.json'), 'utf8').includes('sk-synthetic'));
    const secondPeer = join(run, 'synthetic-codex-2');
    copyFileSync(peer, secondPeer);
    chmodSync(secondPeer, 0o700);
    assert.deepEqual(await hub.request('operation.invoke', { name: 'oxap.settings.save', input: { providerId: 'anthropic-codex', harness: 'oxap-codex', settings: { executable: secondPeer } } }), { accepted: true });
    assert.equal(app.oxapEngine.isCurrentHub(before), false);
    assert.deepEqual(releaseRequests, ['SHA256SUMS.txt', `${version}.tar.gz`]);
    await turn('Synthetic turn after resave', 2);
    assert.equal(servedConfig().adapters['anthropic-codex']?.executable, secondPeer);
    assert.notEqual(await liveHub(app), before);
    assert.deepEqual(await hub.request('operation.invoke', { name: 'oxap.settings.save', input: { providerId: 'anthropic-codex', harness: 'oxap-codex', settings: { executable: 'codex' } } }), { accepted: false, reason: 'anthropic-codex needs an absolute executable path' });
    assert.deepEqual(await hub.request('operation.invoke', { name: 'oxap.settings.save', input: { providerId: 'anthropic-codex', harness: 'sdk' } }), { accepted: true });
    await turn('Synthetic turn after switching the default to Claude Code', 3);
    assert.equal(servedConfig().adapters['anthropic-codex']?.executable, secondPeer);
    assert.deepEqual(errors, []);
    assert.equal(app.db.getSession(firstId)?.config.harness, 'oxap-codex');
    let turnsAcrossRestart = 3;
    if (mode === 'settings-restart-web') {
      await verifyInBrowser(app, { executable: secondPeer, replacement: peer });
      await turn('Synthetic turn after editing the retained executable', ++turnsAcrossRestart);
      assert.equal(servedConfig().adapters['anthropic-codex']?.executable, peer);
    }
    Object.assign(evidence, { port: app.server.port, resavedExecutable: secondPeer, hubRestartedOnSave: true, turnsAcrossRestart, relativePathRefused: true, pass: true });
  } else if (mode === 'no-replay') {
    const observedResults = new Set<string>();
    const recordResults = (rows: unknown[]) => {
      for (const row of rows as Array<{ id: string; type: string; is_error?: boolean }>) {
        if (row.type === 'result' && !row.is_error) observedResults.add(row.id);
      }
    };
    const subscribe = async () => {
      observedResults.clear();
      hub.onEvent<LiveQuerySnapshotEvent>('liveQuery.snapshot', (snapshot) => {
        if (snapshot.subscriptionId === 'replay-chat') recordResults(snapshot.rows);
      });
      hub.onEvent<LiveQueryDeltaEvent>('liveQuery.delta', (delta) => {
        if (delta.subscriptionId === 'replay-chat') recordResults([...(delta.added ?? []), ...(delta.updated ?? [])]);
      });
      await hub.request('liveQuery.subscribe', {
        queryName: 'messages.bySession', params: [firstId, 50], subscriptionId: 'replay-chat',
      });
    };
    const snapshot = () => app!.db.getDatabase().prepare(
      `SELECT seq, timestamp, consumed_seq AS consumedSeq FROM sdk_messages
       WHERE session_id = ? AND message_type = 'user' AND send_status = 'consumed'
       ORDER BY seq`
    ).all(firstId) as Array<{ seq: number; timestamp: string; consumedSeq: number }>;
    const turns = () => calls().filter((call) => call.request.method === 'turn/start').length;
    const sendAndWait = async (content: string, count: number) => {
      await hub.request('message.send', { sessionId: firstId, content });
      await waitFor(
        () => snapshot().length === count && observedResults.size === count,
        content,
        nativeCodex ? 60_000 : 20_000
      );
    };

    await subscribe();
    await sendAndWait('Reply with FIRST.', 1);
    const firstRow = snapshot()[0];
    assert(firstRow?.consumedSeq);
    await new Promise((done) => setTimeout(done, 3_500));
    Object.assign(evidence, { turnsAfterSilence: turns(), firstRowUnchanged: JSON.stringify(snapshot()[0]) === JSON.stringify(firstRow) });
    assert.equal(turns(), 1, 'one send should start one native turn after the silence watchdog runs');
    assert.deepEqual(snapshot(), [firstRow]);

    assert.deepEqual(await hub.request('operation.invoke', { name: 'oxap.settings.save', input: { providerId: 'anthropic-codex', harness: 'sdk' } }), { accepted: true });
    if (!nativeCodex) {
      await app.db.updateSession(firstId, {
        processingState: JSON.stringify({ status: 'processing', phase: 'responding' }),
      });
      assert(app.db.listProcessingSessionIds().includes(firstId));
    }
    await transport.close();
    await app.cleanup();
    app = await createDaemonApp({ config: { ...config, disableWorktrees: true, disableGoalProcessing: true }, verbose: false });
    observeErrors(app);
    hub = new MessageHub({ defaultSessionId: 'global' });
    transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: createLocalSocket });
    hub.registerTransport(transport);
    await transport.initialize();
    await subscribe();
    await sendAndWait('Reply with SECOND.', 2);
    await new Promise((done) => setTimeout(done, 3_500));
    assert.equal(turns(), 2);
    assert.deepEqual(snapshot()[0], firstRow);
    assert.equal(calls().filter((call) => call.request.method === 'thread/start').length, 1);
    assert.equal(calls().filter((call) => call.request.method === 'thread/resume').length, 1);
    assert.deepEqual(errors, []);
    Object.assign(evidence, { turnsAfterRestart: turns(), pass: true });
    console.log('Native turn/start count: 1 before restart, 2 total. First prompt row unchanged.');
  } else if (mode === 'folderless' || mode === 'model-switch') {
    const chatRows = new Map<string, SDKMessage>();
    const replyText = (rows: Iterable<SDKMessage>) => Array.from(rows).flatMap((row) =>
      row.type === 'assistant' ? row.message.content.flatMap((part) => part.type === 'text' ? [part.text] : []) : []
    );
    const replies = () => replyText(app!.db.getSDKMessages(firstId, 1000).messages);
    hub.onEvent('liveQuery.delta', (event) => {
      const delta = event as LiveQueryDeltaEvent;
      if (delta.subscriptionId !== 'oxap-chat') return;
      for (const row of [...(delta.added ?? []), ...(delta.updated ?? [])] as (SDKMessage & { id: string })[]) {
        chatRows.set(row.id, row);
      }
    });
    await hub.request('liveQuery.subscribe', {
      queryName: 'messages.bySession', params: [firstId, 50], subscriptionId: 'oxap-chat',
    });
    const send = async (content: string, count: number, expected: string) => {
      await hub.request('message.send', { sessionId: firstId, content });
      await waitFor(() => replies().length >= count || errors.length > 0, `assistant reply ${count}`, livePeer ? 45000 : undefined);
      assert.deepEqual(errors, []);
      assert.equal(replies().length, count);
      assert(replies().some((reply) => reply.includes(expected)), JSON.stringify(replies()));
      console.log(`Assistant reply ${count}: ${expected}`);
    };
    process.chdir(join(run, 'workspace-a'));
    const switchModel = () => hub.request<{ success: boolean; pending?: unknown }>('session.model.switch', {
      sessionId: firstId, model: 'codex-5.6-luna', provider: 'anthropic-codex',
    });
    if (mode === 'model-switch' && !livePeer) {
      await hub.request('message.send', { sessionId: firstId, content: 'Synthetic turn while switching models' });
      await waitFor(() => calls().some((call) => call.request.method === 'turn/start'), 'first turn started');
      const queued = await switchModel();
      assert(queued.success && queued.pending, JSON.stringify(queued));
      writeFileSync(join(run, 'codex-home/finish-switch-turn'), '');
      await waitFor(() => replies().length === 1 && /^(codex|gpt)-5\.6-luna$/.test(app!.db.getSession(firstId)?.config.model ?? ''), 'first reply and selected model');
    } else {
      await send(livePeer ? 'Reply exactly JADE-ORBIT-25. Use no tools.' : 'Synthetic first turn', 1, livePeer ? 'JADE-ORBIT-25' : 'synthetic reply');
    }
    if (mode === 'folderless') {
      if (!livePeer) assert.equal(calls().find((call) => call.request.method === 'thread/start')?.cwd, process.cwd());
    } else {
      const nativeId = app.db.getSession(firstId)?.sdkSessionId;
      assert(nativeId);
      if (livePeer) {
        await waitFor(() => !first.queryPromise, 'first turn finished');
        const switched = await switchModel();
        assert(switched.success && !switched.pending, JSON.stringify(switched));
      }
      assert.match(app.db.getSession(firstId)?.config.model ?? '', /^(codex|gpt)-5\.6-luna$/);
      await send(livePeer ? 'Repeat the exact marker from your previous reply, then append SAME-THREAD. Use no tools.' : 'Synthetic turn after model switch', 2, livePeer ? 'SAME-THREAD' : 'synthetic reply');
      if (livePeer) assert(replies().some((reply) => reply.includes('JADE-ORBIT-25') && reply.includes('SAME-THREAD')));
      const turns = calls().filter((call) => call.request.method === 'turn/start');
      if (!livePeer) assert.deepEqual(turns.map((call) => call.request.params?.model), ['gpt-6-luna', 'gpt-5.6-luna']);
      assert.equal(app.db.getSession(firstId)?.sdkSessionId, nativeId);
      if (livePeer) {
        await waitFor(() => !first.queryPromise, 'switched turn finished');
        await app.oxapEngine.restart();
        await send('Repeat the exact marker from your first reply, then append RESUMED. Use no tools.', 3, 'RESUMED');
        assert(replies().some((reply) => reply.includes('JADE-ORBIT-25') && reply.includes('RESUMED')));
        assert.equal(app.db.getSession(firstId)?.sdkSessionId, nativeId);
        Object.assign(evidence, { threadResumed: true });
      }
      Object.assign(evidence, { threadPreserved: true, model: app.db.getSession(firstId)?.config.model });
    }
    await waitFor(() => replyText(chatRows.values()).length === replies().length, 'replies visible in the chat reader');
    assert.deepEqual(replyText(chatRows.values()).sort(), replies().sort());
    if (mode === 'model-switch') assert.deepEqual(await first.cancelPendingModelSwitch(), { cancelled: false });
    await waitFor(() => first.getProcessingState().status === 'idle', 'chat turn settled');
    Object.assign(evidence, { replies: replies().length, pass: true });
  } else if (mode === 'model-id') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic model selection' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.some((row) => row.type === 'result') && !first.queryPromise, 'turn with a chosen model');
    const turns = calls().filter((call) => call.request.method === 'turn/start');
    assert.equal(turns.length, 1);
    const sent = turns[0]?.request.params?.model;
    console.log(`stored model=${app.db.getSession(firstId)?.config.model} turn/start model=${sent}`);
    assert.equal(app.db.getSession(firstId)?.config.model, 'codex-6-luna');
    assert.equal(sent, 'gpt-6-luna');
    Object.assign(evidence, { port: app.server.port, storedModel: app.db.getSession(firstId)?.config.model, turnStartModel: sent, threadDefaultModel: 'synthetic-model', pass: true });
  } else if (mode === 'delta-coalesce') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic streamed response' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.some((row) => row.type === 'result') && !first.queryPromise, 'streamed reply');
    const rows = app.db.getSDKMessages(firstId, 1000).messages;
    const assistants = rows.filter((row) => row.type === 'assistant');
    const expected = `synthetic reply${'.'.repeat(95)}`;
    assert.equal(assistants.length, 1);
    const assistant = assistants[0];
    assert(assistant && assistant.type === 'assistant' && assistant.uuid);
    assert.deepEqual(assistant.message.content.map((block) => block.type === 'text' ? block.text : null), [expected]);
    assert.equal(rows.filter((row) => row.type === 'stream_event').length, 0);
    await verifyInBrowser(app, { sessionId: firstId, text: expected, assistantUuid: assistant.uuid });
    Object.assign(evidence, { port: app.server.port, textDeltas: 96, storedAssistantRows: 1, joinedText: expected, pass: true });
  } else if (mode === 'feature-refusal') {
    await first.oxap!.hub;
    const engineHub = await liveHub(app);
    const refusal = await engineHub.request('settings', {
      session_id: firstId,
      request: {
        ...OXAP_ENVELOPE,
        type: 'session.settings.update.request', id: 'synthetic-settings', session_id: firstId,
        payload: { session_id: firstId, compaction_policy: { kind: 'off' } },
      },
    }).then(() => null, (error: Error) => error);
    assert(refusal instanceof OxapHubRequestError);
    assert.equal(refusal.code, 'unsupported_feature');
    assert.equal(refusal.feature, 'session.compaction.policy');
    assert.equal(decideReopenFailure(refusal).mode, 'error');
    Object.assign(evidence, { port: app.server.port, refusedFeature: refusal.feature, unrelatedRefusalPreserved: true, pass: true });
  } else if (mode === 'bad-pin') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic bad digest' });
    await waitFor(() => errors.some((error) => /sha256_mismatch/.test(error)), 'visible digest refusal');
    assert.equal(calls().length, 0);
    assert.equal(existsSync(join(run, 'data/oap/oap-serve.json')), false);
    Object.assign(evidence, { port: app.server.port, mismatchedDigestRefused: true, syntheticPeerStarts: 0, pass: true });
  } else if (mode === 'recovery-empty') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic hold for crash' });
    await waitFor(() => calls().some((call) => call.request.method === 'turn/start'), 'first unfinished turn');
    const engineHub = await liveHub(app);
    const child = (engineHub as unknown as { child: { kill(signal: string): boolean; once(event: string, callback: () => void): void } }).child;
    const exited = new Promise<void>((resolveExit) => child.once('close', resolveExit));
    assert(child.kill('SIGKILL'));
    await exited;
    await waitFor(() => !first.queryPromise, 'first crashed turn stopped');
    unlinkSync(join(stateDirectory, 'session-history.jsonl'));
    await first.oxap!.hub;
    assert.equal(app.db.getSession(firstId)?.metadata.oapRecovery, undefined);
    const notice = 'The previous OXAP Codex thread cannot be resumed. A new thread will start without earlier conversation.';
    assert(app.db.getSDKMessages(firstId, 1000).messages.some((row) => JSON.stringify(row).includes(notice)));
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 1);
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic explicit request after empty recovery' });
    await waitFor(() => calls().filter((call) => call.request.method === 'turn/start').length === 2 && !first.queryPromise, 'explicit turn after empty recovery');
    const turns = calls().filter((call) => call.request.method === 'turn/start');
    assert(!JSON.stringify(turns[1]).includes('Previous conversation excerpt'));
    assert(JSON.stringify(turns[1]).includes('Synthetic explicit request after empty recovery'));
    Object.assign(evidence, { port: app.server.port, emptyRecoveryNoticeSaved: true, emptyExcerptNotAttached: true, automaticResends: 0, pass: true });
  } else if (mode === 'recovery-web' || mode === 'recovery') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic prior completed turn' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.some((row) => row.type === 'result') && !first.queryPromise, 'prior completed turn');
    const saved = app.db.getSession(firstId)?.sdkSessionId;
    assert.equal(saved, 'native-workspace-a');
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic hold for crash' });
    await waitFor(() => calls().filter((call) => call.request.method === 'turn/start').length === 2, 'unfinished turn before hub crash');
    const originalHub = await liveHub(app);
    const child = (originalHub as unknown as { child: { kill(signal: string): boolean; once(event: string, callback: () => void): void } }).child;
    const exited = new Promise<void>((resolveExit) => child.once('close', resolveExit));
    assert(child.kill('SIGKILL'));
    await exited;
    await waitFor(() => !first.queryPromise, 'crashed turn stopped');
    unlinkSync(join(stateDirectory, 'session-history.jsonl'));
    await new Promise((done) => setTimeout(done, 500));
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 2);
    await first.oxap!.hub;
    assert.equal(app.db.getSession(firstId)?.sdkSessionId, 'native-workspace-a-2');
    const excerpt = app.db.getSession(firstId)?.metadata.oapRecovery?.text;
    assert(excerpt?.includes('Synthetic prior completed turn'));
    assert(!excerpt.includes('Synthetic hold for crash'));
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 2);
    if (mode === 'recovery-web') await verifyInBrowser(app, { sessionId: firstId, text: 'The previous OXAP Codex thread cannot be resumed. A new thread will use a saved conversation excerpt with your next message.' });
    const newHub = await liveHub(app);
    const newChild = (newHub as unknown as { child: { kill(signal: string): boolean; once(event: string, callback: () => void): void } }).child;
    const newExit = new Promise<void>((resolveExit) => newChild.once('close', resolveExit));
    assert(newChild.kill('SIGKILL'));
    await newExit;
    await transport.close();
    transport = undefined;
    await app.cleanup();
    app = undefined;
    app = await createDaemonApp({ config: { ...config, disableWorktrees: true, disableGoalProcessing: true }, verbose: false });
    assert.notEqual(app.server.port, 8399);
    assert.notEqual(app.server.port, 8499);
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 2);
    const restored = await app.sessionManager.getSessionAsync(firstId, { startQuery: false, replayPendingMessages: false });
    assert(restored);
    assert(restored.session.metadata.oapRecovery?.text.includes('Synthetic prior completed turn'));
    hub = new MessageHub({ defaultSessionId: 'global' });
    transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: createLocalSocket });
    hub.registerTransport(transport);
    await transport.initialize();
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic explicit recovery request' });
    await waitFor(() => calls().filter((call) => call.request.method === 'turn/start').length === 3 && !restored.queryPromise, 'explicit recovery turn');
    const turns = calls().filter((call) => call.request.method === 'turn/start');
    assert(JSON.stringify(turns[2]).includes('Synthetic prior completed turn'));
    assert(JSON.stringify(turns[2]).includes('Synthetic explicit recovery request'));
    assert(!JSON.stringify(turns[2]).includes('Synthetic hold for crash'));
    assert.equal(app.db.getSession(firstId)?.metadata.oapRecovery, undefined);
    Object.assign(evidence, { port: app.server.port, visibleNoticeSaved: true, priorCrashNotResent: true, unfinishedTurnExcluded: true, summaryPersistedAcrossRestart: true, summaryOnlyOnExplicitTurn: true, automaticResends: 0, pass: true });
  } else if (mode === 'recovery-claim') {
    const queryHub = await first.oxap!.hub;
    const { planMailboxAdmission } = await import('../../../packages/daemon/src/lib/mailbox/admission-plan.ts');
    const { DEFAULT_MAILBOX_ENTRY_POLICY } = await import('../../../packages/daemon/src/lib/mailbox/entry.ts');
    const { RetryPromptIdentity } = await import('../../../packages/daemon/src/lib/agent/retry-prompt-identity.ts');
    const metadata = { ...first.session.metadata, oapRecovery: { previous: 'synthetic-old-thread', text: 'Synthetic saved conversation excerpt', pendingOpen: false } };
    assert.equal(await app.db.updateSession(firstId, { metadata }), 'written');
    first.session.metadata = metadata;
    const agent = planMailboxAdmission({
      id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', to: { kind: 'session', sessionId: firstId },
      origin: 'space_agent', messageUuid: 'synthetic-agent-message', status: 'enqueued',
      message: { type: 'user', message: { role: 'user', content: 'Synthetic agent before explicit request' }, parent_tool_use_id: null },
      policy: DEFAULT_MAILBOX_ENTRY_POLICY, deliveryMode: 'immediate',
    });
    assert.equal(agent.message.inputKind, undefined);
    assert.equal(agent.origin, 'system');
    const repository = app.db.getSDKMessageRepo();
    repository.saveUserMessage(firstId, agent.message, 'submitted', agent.origin);
    assert(!app.db.getSDKMessages(firstId).messages.some((row) => row.uuid === agent.message.uuid));
    const rewrittenAgent = new RetryPromptIdentity().outgoing(agent.message, true);
    assert.notEqual(rewrittenAgent.uuid, agent.message.uuid);
    const submitted = await queryHub.submit(firstId, rewrittenAgent);
    let terminal = false;
    for await (const event of queryHub.events(firstId, submitted.runId, new AbortController().signal)) {
      if (event.type === 'run.completed') { terminal = true; break; }
      if (event.type === 'run.failed' || event.type === 'run.cancelled') throw new Error(`synthetic agent turn ${event.type}`);
    }
    assert(terminal);
    assert(repository.markDeliveryConsumedByUuid(firstId, agent.message.uuid));
    assert.equal(app.db.getSession(firstId)?.metadata.oapRecovery?.claim, undefined);
    const agentTurn = calls().find((call) => call.request.method === 'turn/start');
    assert(agentTurn && JSON.stringify(agentTurn).includes('Synthetic agent before explicit request'));
    assert(!JSON.stringify(agentTurn).includes('Synthetic saved conversation excerpt'));
    const engineHub = await liveHub(app);
    const request = engineHub.request.bind(engineHub);
    let claimObservedBeforeSubmit = false;
    engineHub.request = async (op, params) => {
      if (op === 'submit') {
        assert(app!.db.getSession(firstId)?.metadata.oapRecovery?.claim);
        claimObservedBeforeSubmit = true;
      }
      return request(op, params);
    };
    const db = app.db;
    const updateSession = db.updateSession.bind(db);
    let cleanupFailed = false;
    db.updateSession = async (id, update) => {
      if (id === firstId && update.metadata && 'oapRecovery' in update.metadata && !update.metadata.oapRecovery) {
        if (!cleanupFailed) {
          cleanupFailed = true;
          throw new Error('synthetic recovery marker cleanup failure');
        }
        const retained = db.getSession(firstId)?.metadata.oapRecovery;
        return updateSession(id, { ...update, metadata: { ...update.metadata, oapRecovery: retained } });
      }
      return updateSession(id, update);
    };
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic first explicit request' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.filter((row) => row.type === 'result').length === 1 && !first.queryPromise, 'first recovered turn');
    const claimed = app.db.getSession(firstId)?.metadata.oapRecovery;
    assert(claimed?.claim);
    assert(claimObservedBeforeSubmit);
    assert(cleanupFailed);
    const firstTurns = calls().filter((call) => call.request.method === 'turn/start');
    assert.equal(firstTurns.length, 2);
    assert(JSON.stringify(firstTurns[1]).includes('Synthetic saved conversation excerpt'));
    assert(JSON.stringify(firstTurns[1]).includes('Synthetic first explicit request'));
    db.updateSession = updateSession;
    await transport.close();
    transport = undefined;
    await app.cleanup();
    app = undefined;
    app = await createDaemonApp({ config: { ...config, disableWorktrees: true, disableGoalProcessing: true }, verbose: false });
    assert.notEqual(app.server.port, 8399);
    assert.notEqual(app.server.port, 8499);
    assert.equal(app.db.getSession(firstId)?.metadata.oapRecovery?.claim, claimed.claim);
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 2);
    hub = new MessageHub({ defaultSessionId: 'global' });
    transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: createLocalSocket });
    hub.registerTransport(transport);
    await transport.initialize();
    const resumed = await app.sessionManager.getSessionAsync(firstId, { startQuery: false, replayPendingMessages: false });
    assert(resumed);
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic second explicit request' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.filter((row) => row.type === 'result').length === 2 && !resumed.queryPromise, 'explicit turn after restart');
    const turns = calls().filter((call) => call.request.method === 'turn/start');
    assert.equal(turns.length, 3);
    assert(!JSON.stringify(turns[2]).includes('Synthetic saved conversation excerpt'));
    assert(JSON.stringify(turns[2]).includes('Synthetic second explicit request'));
    if (process.env.VERIFY_BROWSER) await verifyInBrowser(app, { sessionId: firstId, text: 'Synthetic second explicit request' });
    Object.assign(evidence, { port: app.server.port, submittedAgentForwardedWithoutExcerpt: true, presetRecoveryClaimedBeforeSubmit: true, markerCleanupFailed: true, markerSurvivedRestart: true, excerptAttachedOnce: true, explicitTurns: 2, automaticResends: 0, pass: true });
  } else if (mode === 'fresh-clear') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic original conversation' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.filter((row) => row.type === 'result').length === 1 && !first.queryPromise, 'original native turn');
    const nativeId = app.db.getSession(firstId)?.sdkSessionId;
    assert.equal(nativeId, 'native-workspace-a');
    await first.startFreshContext();
    assert.equal(first.session.sdkSessionId, 'native-workspace-a-2');
    assert.equal(app.db.getSession(firstId)?.sdkSessionId, 'native-workspace-a-2');
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 1);
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic explicit next message' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.filter((row) => row.type === 'result').length === 2 && !first.queryPromise, 'explicit turn after fresh clear');
    let handedOff = false;
    const workerDeps: AgentMessageDeliveryDeps = {
      workflowRunId: 'synthetic-run',
      taskRepo: { getTask: () => ({ id: 'synthetic-task', workflowRunId: 'synthetic-run', status: 'in_progress' }) },
      nodeExecutionRepo: { listByWorkflowRun: () => [{ agentSessionId: firstId, agentName: 'reviewer', workflowNodeId: 'synthetic-node' }] },
      resolveTerminalStatus: () => null,
      isPostApprovalWorker: () => false,
      ensureSession: async () => ({ kind: 'resolved', sessionId: firstId, created: false }),
      getSessionAsync: async () => first,
      withSessionInjectLock: (_sessionId, fn) => fn(),
      isRateOrUsageLimited: () => false,
      slotResetsContext: () => true,
      hasActiveDeliveryJob: () => false,
      hasUnconsumedDeliveredWork: () => false,
      hasHeldDeliveryBacklog: () => false,
      hasSettledDelivery: () => false,
      mailboxDeliveryPending: () => true,
      verifyDeliveryContent: () => {},
      handoffToMailbox: async (args) => {
        assert.equal(args.deliveryMode, undefined);
        assert.equal(first.session.sdkSessionId, 'native-workspace-a-3');
        handedOff = true;
        return { kind: 'enqueued', id: 'synthetic-mailbox' };
      },
      recordActivity: () => {},
    };
    const delivered = await deliverAgentMessageToTarget({
      deps: workerDeps,
      target: { kind: 'worker', taskId: 'synthetic-task', agentName: 'reviewer', workflowNodeId: 'synthetic-node' },
      message: 'Synthetic worker task',
      messageId: 'synthetic-worker-message',
    });
    assert.equal(delivered.state, 'delivered');
    assert(handedOff);
    assert.equal(first.session.sdkSessionId, 'native-workspace-a-3');
    assert.equal(app.db.getSession(firstId)?.sdkSessionId, 'native-workspace-a-3');
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 2);
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic second explicit message' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.filter((row) => row.type === 'result').length === 3 && !first.queryPromise, 'explicit turn after second clear');
    const turns = calls().filter((call) => call.request.method === 'turn/start');
    assert.deepEqual(turns.map((call) => (call.request.params as { threadId?: string }).threadId), [nativeId, 'native-workspace-a-2', 'native-workspace-a-3']);
    assert(turns.every((call) => !JSON.stringify(call).includes('/clear')));
    assert.equal(calls().filter((call) => call.request.method === 'thread/start').length, 3);
    Object.assign(evidence, { port: app.server.port, bothClearPathsCreatedFreshThreads: true, resetPerTurnWorkerHandedOff: true, distinctIdsPersisted: true, controlMessagesSent: 0, explicitTurns: turns.length, pass: true });
  } else if (mode === 'fresh-clear-crash') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic prior conversation' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.some((row) => row.type === 'result') && !first.queryPromise, 'prior native turn');
    const nativeId = app.db.getSession(firstId)?.sdkSessionId;
    assert.equal(nativeId, 'native-workspace-a');
    const engineHub = await liveHub(app);
    const child = (engineHub as unknown as { child: { pid: number; kill(signal: string): boolean; once(event: string, callback: () => void): void } }).child;
    assert(child && child.pid > 0);
    const mutable = engineHub as unknown as { request: (op: string, params: Record<string, unknown>) => Promise<unknown> };
    const originalRequest = mutable.request.bind(engineHub);
    mutable.request = async (op, params) => {
      const result = await originalRequest(op, params);
      if (op === 'close' && params.session_id === firstId) {
        const exited = new Promise<void>((resolveExit) => child.once('close', resolveExit));
        assert(child.kill('SIGKILL'));
        await exited;
        throw new Error('synthetic hub crash after close');
      }
      return result;
    };
    await assert.rejects(first.clearConversationContext(), /could not clear/i);
    assert.equal(app.db.getSession(firstId)?.metadata?.oapClearThreadId, nativeId);
    assert.equal(app.db.getSession(firstId)?.sdkSessionId, nativeId);
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 1);
    await first.oxap!.hub;
    assert.equal(app.db.getSession(firstId)?.sdkSessionId, 'native-workspace-a-2');
    assert.equal(app.db.getSession(firstId)?.metadata?.oapClearThreadId, undefined);
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 1);
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic message after interrupted clear' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.filter((row) => row.type === 'result').length === 2 && !first.queryPromise, 'turn after interrupted clear');
    const turns = calls().filter((call) => call.request.method === 'turn/start');
    assert.equal((turns[1].request.params as { threadId?: string }).threadId, 'native-workspace-a-2');
    Object.assign(evidence, { port: app.server.port, hubCrashedAfterClose: true, intentSurvived: true, freshIdPersisted: true, automaticResends: 0, pass: true });
  } else if (mode === 'submit-internal') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic crash during admission' });
    await waitFor(() => calls().some((call) => call.request.method === 'turn/start'), 'native submit before crash');
    await waitFor(() => errors.length > 0 && !first.queryPromise, 'visible uncertain submit outcome');
    await new Promise((done) => setTimeout(done, 500));
    assert.equal(app.db.getUserMessagesByStatus(firstId, 'submitted').total, 1);
    assert.equal(app.db.getUserMessagesByStatus(firstId, 'failed').total, 0);
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 1);
    Object.assign(evidence, { port: app.server.port, backendOutcomeUnknown: true, submittedRows: 1, failedRows: 0, automaticResends: 0, pass: true });
  } else if (['missing-history', 'missing-history-web', 'clear-missing-history', 'clear-missing-history-web'].includes(mode)) {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic prior turn' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.some((row) => row.type === 'result') && !first.queryPromise, 'prior native turn');
    const saved = app.db.getSession(firstId)?.sdkSessionId;
    assert.equal(saved, 'native-workspace-a');
    const engineHub = await liveHub(app);
    const child = (engineHub as unknown as { child: { pid: number; kill(signal: string): boolean; once(event: string, callback: () => void): void } }).child;
    assert(child && child.pid > 0);
    const exited = new Promise<void>((resolveExit) => child.once('close', resolveExit));
    assert(child.kill('SIGKILL'));
    await exited;
    unlinkSync(join(stateDirectory, 'session-history.jsonl'));
    if (mode.startsWith('clear-')) {
      await assert.rejects(first.clearConversationContext(), /cannot be resumed/i);
    } else await assert.rejects(Promise.resolve(first.oxap!.hub), /cannot be resumed/i);
    const notices = app.db.getSDKMessages(firstId, 1000).messages.filter((row) => JSON.stringify(row).includes('The previous OXAP Codex thread cannot be resumed'));
    assert.equal(notices.length, 1);
    assert.equal(app.db.getSDKMessages(firstId, 1000).messages.filter((row) => JSON.stringify(row).includes('Could not clear the Codex thread')).length, 0);
    assert.equal(app.db.getSession(firstId)?.sdkSessionId, saved);
    assert.equal(calls().filter((call) => call.request.method === 'thread/start').length, 1);
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 1);
    if (mode.endsWith('-web')) await verifyInBrowser(app, { sessionId: firstId, text: 'The previous OXAP Codex thread cannot be resumed. No new thread was started.' });
    Object.assign(evidence, { port: app.server.port, visibleNoticeSaved: true, noticeCount: notices.length, priorThreadIdPreserved: true, newThreads: 0, automaticResends: 0, pass: true });
  } else if (mode === 'reopen') {
    const seen: Array<{ type: string; uuid?: string }> = [];
    const handler = first.onSDKMessage.bind(first);
    first.onSDKMessage = async (...args) => { seen.push({ type: args[0].type, uuid: args[0].uuid }); await handler(...args); };
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic first native turn' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.filter((row) => row.type === 'result').length === 1 && !first.queryPromise, 'first native turn');
    const saved = app.db.getSession(firstId)?.sdkSessionId;
    assert.equal(saved, 'native-workspace-a');
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic second native turn' });
    await waitFor(() => app!.db.getSDKMessages(firstId, 1000).messages.filter((row) => row.type === 'result').length === 2 && !first.queryPromise, 'second native turn');
    assert.equal(calls().filter((call) => call.request.method === 'thread/start').length, 1);
    const engineHub = await liveHub(app);
    const child = (engineHub as unknown as { pid?: number; child: { pid: number; kill(signal: string): boolean; once(event: string, callback: () => void): void } }).child;
    assert(child && child.pid > 0);
    const exited = new Promise<void>((resolveExit) => child.once('close', resolveExit));
    assert(child.kill('SIGKILL'));
    await exited;
    await new Promise((done) => setTimeout(done, 500));
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 2);
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic explicit turn after hub restart' });
    await waitFor(() => {
      const results = app!.db.getSDKMessages(firstId, 1000).messages.filter((row) => row.type === 'result');
      Object.assign(evidence, { observedResults: results.map((row) => row.uuid), seenResults: seen.filter((row) => row.type === 'result'), errors, queryActive: !!first.queryPromise });
      return results.length === 3 && !first.queryPromise;
    }, 'explicit turn after native reopen');
    assert.equal(new Set(seen.filter((row) => row.type === 'result').map((row) => row.uuid)).size, 3);
    const resumes = calls().filter((call) => call.request.method === 'thread/resume');
    const turns = calls().filter((call) => call.request.method === 'turn/start');
    assert.equal(resumes.length, 1);
    assert.equal((resumes[0].request.params as { threadId?: string }).threadId, saved);
    assert.equal(turns.length, 3);
    assert.equal(app.db.getSession(firstId)?.sdkSessionId, saved);
    assert.equal(calls().filter((call) => call.request.method === 'thread/start').length, 1);
    Object.assign(evidence, { port: app.server.port, nativeThreadIdSaved: true, sameThreadReopened: true, explicitTurns: turns.length, automaticResends: 0, pass: true });
  } else if (mode === 'retry') {
    const failure = await Promise.resolve(first.oxap!.hub).then(() => '', (error: Error) => error.message);
    assert(failure, 'the first synthetic app-server start must fail');
    const resumedHub = await first.oxap!.hub;
    assert(resumedHub);
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic after open retry' });
    await waitFor(() => app!.db.getSDKMessages(firstId).messages.some((row) => row.type === 'result'), 'turn after open retry');
    const turns = calls().filter((call) => call.request.method === 'turn/start');
    assert.equal(turns.length, 1);
    assert(JSON.stringify(turns[0]).includes('Synthetic after open retry'));
    Object.assign(evidence, { port: app.server.port, firstOpenFailed: true, laterOpenSucceeded: true, submittedTurns: turns.length, pass: true });
  } else if (mode === 'first-crash') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic hold for crash' });
    await waitFor(() => calls().some((call) => call.request.method === 'turn/start'), 'first turn before hub crash');
    assert.equal(app.db.getSession(firstId)?.metadata?.messageCount ?? 0, 0);
    const engineHub = await liveHub(app);
    const child = (engineHub as unknown as { child: { pid: number; kill(signal: string): boolean; once(event: string, callback: () => void): void } }).child;
    assert(child && child.pid > 0);
    const exited = new Promise<void>((resolveExit) => child.once('close', resolveExit));
    assert(child.kill('SIGKILL'));
    await exited;
    await waitFor(() => errors.some((error) => /OAP hub exited/.test(error)), 'visible first-turn failure');
    await new Promise((done) => setTimeout(done, 4000));
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 1);
    assert.equal(calls().filter((call) => call.request.method === 'thread/start').length, 1);
    await first.oxap!.hub;
    assert.equal(calls().filter((call) => call.request.method === 'thread/resume').length, 1);
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 1);
    assert.equal(app.oxapEngine.isCurrentHub(engineHub), false);
    const { sessionId: freshId } = await makeSession('workspace-b');
    await hub.request('message.send', { sessionId: freshId, content: 'Synthetic fresh session after first-turn crash' });
    await waitFor(() => app!.db.getSDKMessages(freshId).messages.some((row) => row.type === 'result'), 'fresh session after first-turn crash');
    assert.equal(calls().filter((call) => call.request.method === 'thread/start').length, 2);
    assert.equal(calls().filter((call) => call.request.method === 'turn/start' && JSON.stringify(call).includes('Synthetic hold for crash')).length, 1);
    Object.assign(evidence, { port: app.server.port, priorCompletedTurns: 0, crashedRunSubmissions: 1, automaticResendsObserved: 0, freshSessionAfterCrash: true, pass: true });
  } else if (mode === 'lifecycle') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic gated admission' });
    await waitFor(() => existsSync(join(run, 'codex-home/admission-waiting')), 'native submit before acceptance');
    assert.equal(app.db.getUserMessagesByStatus(firstId, 'submitted').messages.length, 1);
    assert.equal(app.db.getUserMessagesByStatus(firstId, 'consumed').messages.length, 0);
    assert.equal(app.db.getSDKMessages(firstId).messages.filter((row) => row.type === 'result').length, 0);
    writeFileSync(join(run, 'codex-home/admission-release'), 'synthetic');
    await waitFor(() => existsSync(join(run, 'codex-home/terminal-waiting')), 'native acceptance before terminal');
    await waitFor(() => app!.db.getUserMessagesByStatus(firstId, 'consumed').messages.length === 1, 'accepted prompt consumed');
    assert.equal(app.db.getSDKMessages(firstId).messages.filter((row) => row.type === 'result').length, 0);
    writeFileSync(join(run, 'codex-home/terminal-release'), 'synthetic');
    await waitFor(() => app!.db.getSDKMessages(firstId).messages.filter((row) => row.type === 'result').length === 1 && !first.queryPromise, 'single terminal result');
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 1);
    Object.assign(evidence, { port: app.server.port, submittedBeforeAcceptance: true, consumedAfterAcceptance: true, terminalResults: 1, submittedTurns: 1, pass: true });
  } else if (mode === 'native-crash') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic native crash' });
    await waitFor(() => app!.db.getSDKMessages(firstId).messages.some((row) => row.type === 'result') && !first.queryPromise, 'native crash terminal');
    const results = app.db.getSDKMessages(firstId).messages.filter((row) => row.type === 'result');
    assert.equal(results.length, 1);
    assert.equal(results[0].is_error, true);
    assert.equal(calls().filter((call) => call.request.method === 'turn/start').length, 1);
    Object.assign(evidence, { port: app.server.port, nativeCrashErrorTerminals: results.length, submittedTurns: 1, pass: true });
  } else if (mode === 'cancel') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic hold for crash' });
    await waitFor(() => calls().some((call) => call.request.method === 'turn/start'), 'turn before interrupt');
    await waitFor(() => app!.db.getUserMessagesByStatus(firstId, 'consumed').messages.length === 1, 'accepted prompt before interrupt');
    await first.handleInterrupt();
    await waitFor(() => app!.db.getSDKMessages(firstId).messages.filter((row) => row.type === 'result').length === 1, 'cancellation terminal');
    const results = app.db.getSDKMessages(firstId).messages.filter((row) => row.type === 'result');
    assert.equal(results.length, 1);
    assert.equal(results[0].is_error, true);
    assert.equal(calls().filter((call) => call.request.method === 'turn/interrupt').length, 1);
    Object.assign(evidence, { port: app.server.port, cancellationTerminals: results.length, nativeInterrupts: 1, pass: true });
  } else if (mode === 'question') {
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic free text question' });
    await waitFor(() => errors.some((error) => /unsupported text question/i.test(error)), 'visible unsupported text question');
    const interruptions = calls().filter((call) => call.request.method === 'turn/interrupt');
    assert.equal(interruptions.length, 1);
    const inputReplies = calls().map((call) => call.request as { id?: number; method?: string; result?: unknown; error?: { code?: number } }).filter((request) => request.id === 900 && !request.method);
    assert.equal(inputReplies.length, 1);
    assert.equal(inputReplies[0].error?.code, -32800);
    assert.equal(inputReplies[0].result, undefined);
    Object.assign(evidence, { port: app.server.port, freeTextQuestionCancelled: true, freeTextAutoAnswered: false, nativeDenialCode: inputReplies[0].error?.code, interruptRequests: interruptions.length, visibleReason: errors.find((error) => /unsupported text question/i.test(error)), pass: true });
  } else {
    const { sessionId: secondId } = await makeSession('workspace-b');
    const second = app.sessionManager.getSession(secondId);
    assert(second);
    let firstResults = 0;
    let secondResults = 0;
    let notifyResult!: () => void;
    const resultArrived = new Promise<void>((resolveResult) => { notifyResult = resolveResult; });
    const holdResult = new Promise<void>((resolveResult) => { releaseResult = resolveResult; });
    const firstHandler = first.onSDKMessage.bind(first);
    first.onSDKMessage = async (...args) => {
      await firstHandler(...args);
      if (args[0].type === 'result' && ++firstResults === 1) { notifyResult(); await holdResult; }
    };
    const secondHandler = second.onSDKMessage.bind(second);
    second.onSDKMessage = async (...args) => { await secondHandler(...args); if (args[0].type === 'result') secondResults++; };
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic first workspace prompt' });
    await Promise.race([resultArrived, new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error(`first result timed out: ${JSON.stringify(errors)}`)), 20000); timer.unref(); })]);
    const secondSend = first.messageQueue.enqueueWithId('synthetic-window-message', 'Synthetic queued prompt', false, { durable: true });
    assert(first.messageQueue.hasQueuedMessages());
    await hub.request('message.send', { sessionId: secondId, content: 'Synthetic second workspace prompt' });
    assert(releaseResult);
    releaseResult();
    await secondSend;
    await waitFor(() => firstResults === 2 && !first.queryPromise && !first.messageQueue.isRunning(), 'queued first-session turn');
    await waitFor(() => secondResults === 1 && !second.queryPromise && !second.messageQueue.isRunning(), 'second workspace turn');
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic later prompt' });
    await waitFor(() => firstResults === 3 && !first.queryPromise && !first.messageQueue.isRunning(), 'later first-session turn');
    const firstHub = await first.oxap!.hub;
    assert.equal(await first.oxap!.hub, firstHub);
    assert.notEqual(await second.oxap!.hub, firstHub);
    const engineHub = await liveHub(app);
    assert.equal(await liveHub(app), engineHub);
    const allCalls = calls();
    const starts = allCalls.filter((call) => call.request.method === 'thread/start');
    assert.equal(starts.length, 2);
    for (const name of ['workspace-a', 'workspace-b']) {
      const start = starts.find((call) => call.cwd === join(run, name));
      assert.equal(start?.request.params?.cwd, join(run, name));
      assert.equal(start?.request.params?.approvalPolicy, 'on-request');
      assert.equal(start?.request.params?.sandbox, 'workspace-write');
      assert.equal(start?.request.params?.developerInstructions, undefined);
    }
    const accountReads = allCalls.filter((call) => call.request.method === 'account/read');
    assert.equal(accountReads.length, 2);
    const bootstrapPids = new Set(accountReads.map((call) => call.pid));
    assert.equal(bootstrapPids.size, 2);
    const bootstrapCalls = allCalls.filter((call) => bootstrapPids.has(call.pid));
    const adapterCalls = allCalls.filter((call) => !bootstrapPids.has(call.pid));
    assert(adapterCalls.every((call) => [join(run, 'workspace-a'), join(run, 'workspace-b')].includes(call.cwd)));
    assert(allCalls.every((call) => call.codexHome === join(run, 'codex-home')));
    assert.equal(bootstrapCalls.filter((call) => call.request.method === 'initialize' && call.request.params?.capabilities?.experimentalApi === true).length, 2);
    assert(adapterCalls.filter((call) => call.request.method === 'initialize').every((call) => call.request.params?.capabilities?.experimentalApi !== true));
    assert.equal(firstResults, 3);
    assert.equal(secondResults, 1);
    assert.equal(errors.length, 0, JSON.stringify(errors));
    await hub.request('session.delete', { sessionId: secondId });
    assert.equal(app.db.getSession(secondId), null);
    await assert.rejects(Promise.resolve(second.oxap!.hub), /deleted/i);
    const live = await engineHub.request('sessions') as { sessions: Array<{ session_id: string }> };
    assert(live.sessions.some((entry) => entry.session_id === firstId));
    assert(!live.sessions.some((entry) => entry.session_id === secondId));
    const { sessionId: idleId } = await makeSession('workspace-b');
    const idle = app.sessionManager.getSession(idleId);
    assert(idle);
    await idle.oxap!.hub;
    await hub.request('message.send', { sessionId: firstId, content: 'Synthetic hold for crash' });
    await waitFor(() => calls().some((call) => call.request.method === 'turn/start' && JSON.stringify(call).includes('Synthetic hold for crash')), 'in-flight run before hub crash');
    const child = (engineHub as unknown as { child: { pid: number; kill(signal: string): boolean; once(event: string, callback: () => void): void } }).child;
    assert(child && child.pid > 0);
    const exited = new Promise<void>((resolveExit) => child.once('close', resolveExit));
    assert(child.kill('SIGKILL'));
    await exited;
    await waitFor(() => errors.some((error) => /OAP hub exited/.test(error)), 'visible hub failure');
    await new Promise((done) => setTimeout(done, 2500));
    const heldTurns = calls().filter((call) => call.request.method === 'turn/start' && JSON.stringify(call).includes('Synthetic hold for crash'));
    assert.equal(heldTurns.length, 1);
    assert.equal(calls().filter((call) => call.request.method === 'thread/start').length, 3);
    assert.equal(app.oxapEngine.isCurrentHub(engineHub), false);
    await idle.oxap!.hub;
    await first.oxap!.hub;
    assert.equal(calls().filter((call) => call.request.method === 'thread/resume').length, 2);
    assert.equal(calls().filter((call) => call.request.method === 'turn/start' && JSON.stringify(call).includes('Synthetic hold for crash')).length, 1);
    const restartedHub = await liveHub(app);
    assert.notEqual(restartedHub, engineHub);
    const { sessionId: freshId } = await makeSession('workspace-b');
    await hub.request('message.send', { sessionId: freshId, content: 'Synthetic fresh session after crash' });
    await waitFor(() => app!.db.getSDKMessages(freshId).messages.some((row) => row.type === 'result'), 'fresh session after hub crash');
    assert.equal(calls().filter((call) => call.request.method === 'thread/start').length, 4);
    assert.equal(calls().filter((call) => call.request.method === 'turn/start' && JSON.stringify(call).includes('Synthetic hold for crash')).length, 1);
    Object.assign(evidence, { port: app.server.port, runtimeInjected: false, distinctWorkspaceSessions: 2, queryHubsPerSession: true, sharedDaemonHub: true, deletedSessionReleased: true, remainingSessionKept: true, firstSessionCompletedTurns: firstResults, secondSessionCompletedTurns: secondResults, resultWindowQueued: true, queuedVia: 'messageQueue', textDeltasPerTurn: 96, isolatedCodexHome: true, approvalPolicy: 'on-request', sandbox: 'workspace-write', developerInstructionsSent: false, experimentalApiEnabled: false, crashedRunSubmissions: heldTurns.length, automaticResendsObserved: 0, restartOnLaterUse: true, savedHistoryReopened: true, freshSessionAfterCrash: true, pass: true });
  }
  assert.equal(gateCalls, 0);
  assert.deepEqual(app.sessionManager.getTrackedAgentRootPidsSplit().live, []);
} catch (error) {
  console.error('OAP workspace proof failed:', error);
  throw error;
} finally {
  releaseResult?.();
  if (existsSync(join(run, 'codex-home/calls.jsonl'))) copyFileSync(join(run, 'codex-home/calls.jsonl'), join(run, 'evidence/calls.jsonl'));
  await transport?.close();
  await app?.cleanup();
  const provider = getProviderRegistry().get('anthropic-codex');
  if (provider instanceof AnthropicToCodexBridgeProvider) provider.stopAllBridgeServers();
  evidence.cleaned = true;
  writeFileSync(join(run, 'evidence/oap-workspace-wire.json'), JSON.stringify(evidence, null, 2));
}
if (mode === 'no-replay') process.exit(0);
