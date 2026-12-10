process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';

const [portText, runText] = process.argv.slice(2);
assert(runText);
const run = resolve(runText);
const port = Number(portText);
assert(port > 0 && port !== 8399);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const dbPath = join(run, 'data/daemon.db');
assert(!existsSync(dbPath), 'fresh synthetic DB required');
mkdirSync(join(run, 'evidence'), { recursive: true });
const evidence: unknown[] = [];
const app = await createDaemonApp({ config: getConfig({ port, host: '127.0.0.1', dbPath }), verbose: false });
app.server.stop();
const files = new Map([...new Bun.Glob('**/*').scanSync({ cwd: 'packages/web/dist', onlyFiles: true })].map((path) => [`/${path}`, Bun.file(resolve('packages/web/dist', path))]));
const server = Bun.serve({
  hostname: '127.0.0.1', port,
  async fetch(request, server) {
    if (new URL(request.url).pathname === '/ws') {
      if (server.upgrade(request, { data: { connectionSessionId: 'global', device: await app.authenticateUpgrade(request, server.requestIP(request)?.address ?? null) } })) return;
      return new Response('Upgrade failed', { status: 500 });
    }
    const { pathname } = new URL(request.url);
    if (pathname === '/pair' && request.method === 'POST') return app.handlePair(request);
    return new Response(files.get(pathname) ?? Bun.file(resolve('packages/web/dist', pathname === '/neo' ? 'neo/index.html' : 'index.html')));
  },
  websocket: createWebSocketHandlers(app.transport, app.sessionManager),
});
let ws: WebSocket | undefined;
try {
  await app.spaceRuntimeService.ready();
  ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: `Bearer ${await readLocalCredential()}` } } as never);
  await new Promise<void>((done, fail) => { ws!.onopen = () => done(); ws!.onerror = () => fail(new Error('connect')); });
  const rpc = (name: string, input: unknown = {}) => new Promise<any>((done, fail) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => fail(new Error(`RPC timeout: ${name}`)), 10000);
    ws!.onmessage = (event) => {
      const reply = JSON.parse(String(event.data));
      if (reply.id !== id && reply.requestId !== id) return;
      clearTimeout(timer);
      evidence.push({ name, input, reply });
      if (reply.error) fail(new Error(JSON.stringify(reply.error))); else done(reply.data);
    };
    ws!.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  const root = await rpc('neo.open');
  assert(root.ok);
  const db = app.db.getDatabase();
  const handler = createOperationMcpHandler(() => app.sessionManager.getOperationRegistry(), () => ({ sessionId: root.sessionId, role: 'neo' }));
  const mcp = async (name: string, input: unknown) => {
    const reply = await handler({ name, input });
    evidence.push({ name, input, mcp: reply });
    assert(!reply.isError, JSON.stringify(reply));
    return JSON.parse(reply.content[0].text);
  };
  const routing = (key: string, value: unknown) => ({ pack: 'model-routing', scope: { kind: 'global', key: '' }, key, value });
  for (const language of ['en', 'zh-Hans'] as const) {
    const other = language === 'en' ? 'zh-Hans' : 'en';
    app.db.updateGlobalSettings({ language });
    const values = [
      { pack: 'coding', scope: { kind: 'repo', key: 'synthetic/one' }, key: 'mergePolicy', value: 'review_bot' },
      { pack: 'coding', scope: { kind: 'repo', key: 'synthetic/two' }, key: 'mergePolicy', value: 'human' },
      { pack: 'coding', scope: { kind: 'repo', key: 'synthetic/one' }, key: 'reviewBot', value: 'synthetic-bot' },
      { pack: 'coding', scope: { kind: 'repo', key: 'synthetic/one' }, key: 'humanSignoff', value: ['docs/**', 'label:needs-human', 'docs/a|b/**', 'docs/`draft`/**', 'docs\\windows/**'] },
      routing('routes', [{ kind: 'review', repos: ['synthetic/one'], lines: [{ provider: 'p1', model: 'm1', harness: 'h1', effort: 'high', stopAtPercent: 80 }, { provider: 'p2', model: 'm2' }] }]),
      routing('onHold', [{ reason: 'limit', action: 'move', afterMinutes: language === 'en' ? 30 : 45 }]),
    ];
    const request = { requestId: `synthetic-settings-${language}`, values };
    const receipt = await mcp('pack.preferences.ask', request);
    assert(receipt.ok);
    const { question } = await rpc('neo.question.get', { questionId: receipt.questionId });
    const bound = db.prepare('SELECT values_json, question_text FROM neo_pack_preference_proposals WHERE question_id=?').get(question.id) as { values_json: string; question_text: string };
    assert.equal(bound.values_json, JSON.stringify(values));
    assert.equal(bound.question_text, question.text);
    const browsers: unknown[] = [];
    for (const shown of [other, language]) {
      app.db.updateGlobalSettings({ language: shown });
      assert.equal((await mcp('pack.preferences.ask', request)).questionId, question.id);
      assert.equal((await rpc('neo.question.get', { questionId: question.id })).question.text, question.text);
      const { code } = await rpc('device.pair.create', { kind: 'human', name: 'Synthetic settings browser' });
      assert(code, 'no pairing code');
      writeFileSync(join(run, 'fixture.json'), JSON.stringify({ code, questionId: question.id, stored: language, language: shown, apply: shown === language }));
      const browser = Bun.spawn([process.env.VERIFY_NODE!, '.claude/skills/verify/pack-settings-readable-table.mjs', String(port), run], { stdout: 'inherit', stderr: 'inherit' });
      assert.equal(await browser.exited, 0, 'headless question render failed');
      browsers.push(JSON.parse(readFileSync(join(run, `evidence/setting-${language}-shown-${shown}.json`), 'utf8')));
    }
    const answer = await rpc('neo.question.get', { questionId: question.id });
    assert.deepEqual(answer.question.answer, [question.options[0]]);
    assert.equal(answer.answeredByHuman, true);
    const saved = (await rpc('pack.preferences.list')).preferences;
    for (const value of values) assert(saved.some((row: any) => row.pack === value.pack && row.scope.key === value.scope.key && row.key === value.key && JSON.stringify(row.value) === JSON.stringify(value.value) && row.setBy === 'human'));
    evidence.push({ language, bound, saved, browsers });
  }
  console.log(`PASS: setting cards read as one sentence per change in both languages, whichever one they were stored in, and real browser approval applies exact bound values. ${run}/evidence/observed.json`);
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
  ws?.close();
  server.stop(true);
  await app.cleanup();
}
