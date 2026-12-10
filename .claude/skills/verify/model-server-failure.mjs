import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, evidenceDir, mode = 'http'] = process.argv.slice(2);
const run = process.env.RUN;
assert(run && evidenceDir && Number(port) > 0 && Number(port) !== 8399);
assert(['http', 'stream', 'overload'].includes(mode));
mkdirSync(evidenceDir, { recursive: true });

const overload = mode === 'overload';
const CRASH = overload
  ? 'the engine is overloaded'
  : 'engine stopped unexpectedly, exit code 1';
const PROMPT = 'Say MODEL_SERVER_RECOVERED.';
const evidence = { mode, crashed: 0, answered: 0, requestsAt: [], states: [] };
const startedAt = Date.now();
const seconds = () => Math.round((Date.now() - startedAt) / 1000);
let broken = true;
const model = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (!req.url.endsWith('/chat/completions')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"data":[{"id":"local-model"}]}');
    return;
  }
  const error = JSON.stringify({
    error: { type: 'server_error', message: overload ? CRASH : `${CRASH} at http://10.0.0.7:9000 api_key=hunter2` },
  });
  if (broken) {
    if (body.includes(PROMPT)) {
      evidence.crashed += 1;
      evidence.requestsAt.push(seconds());
    }
    if (mode !== 'stream') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(error);
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${error}\n\n`);
    }
    return;
  }
  if (body.includes(PROMPT)) evidence.answered += 1;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write('data: {"choices":[{"delta":{"content":"MODEL_SERVER_RECOVERED"}}]}\n\n');
  res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});
await new Promise((done) => model.listen(0, '127.0.0.1', done));

const rpc = (name, input) =>
  JSON.parse(
    execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
      env: { ...process.env, VERIFY_PORT: port, HYPERNEO_DATA_DIR: join(run, 'data') },
      maxBuffer: 64 * 1024 * 1024,
    }).toString()
  ).reply;
const until = async (label, minutes, read) => {
  const deadline = Date.now() + minutes * 60_000;
  for (;;) {
    const value = await read();
    if (value) return value;
    assert(Date.now() < deadline, `timed out: ${label}`);
    await new Promise((done) => setTimeout(done, 2000));
  }
};

const retries = process.env.VERIFY_CLI_RETRIES ?? '3';
mkdirSync(join(run, 'home/.claude'), { recursive: true });
writeFileSync(
  join(run, 'home/.claude/settings.json'),
  JSON.stringify({ env: { CLAUDE_CODE_MAX_RETRIES: retries } })
);

let browser;
let record;
try {
  for (const server of rpc('rpc:mcp.registry.list', {}).servers)
    rpc('rpc:mcp.registry.setEnabled', { id: server.id, enabled: false });
  rpc('rpc:customEndpoints.add', {
    endpoint: {
      id: 'local',
      name: 'Local model',
      type: 'openai-chat',
      baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
      models: [{ id: 'local-model', name: 'Local model', capabilities: { toolUse: true } }],
    },
  });
  rpc('rpc:models.list', { forceRefresh: true });
  const { sessionId } = rpc('rpc:session.create', {
    workspacePath: join(run, 'home'),
    title: 'Model server failure',
    config: { model: 'local-model', provider: 'custom:local', thinkingLevel: 'off' },
  });
  const state = () => {
    const raw = rpc('rpc:session.get', { sessionId }).session.processingState;
    const now = raw ? JSON.parse(raw) : { status: 'idle' };
    if (evidence.states.at(-1)?.status !== now.status) evidence.states.push({ at: seconds(), ...now });
    return now;
  };
  const messages = () => rpc('rpc:message.sdkMessages', { sessionId }).sdkMessages;

  record = () => {
    evidence.messages = messages().map(({ type, subtype, error, error_status, api_error_status, result, retry_delay_ms, message }) => ({
      type, subtype, error, error_status, api_error_status, result, retry_delay_ms, content: message?.content,
    }));
  };
  const sentAt = Date.now();
  rpc('rpc:message.send', { sessionId, content: PROMPT });
  evidence.hold = await until('the failed turn is held', Number(process.env.VERIFY_HOLD_MINUTES ?? 3), () => {
    const now = state();
    return now.status === 'rate_limit_cooldown' && now;
  });
  evidence.secondsToHold = Math.round((Date.now() - sentAt) / 1000);
  evidence.result = messages().findLast((message) => message.type === 'result') ?? null;
  evidence.chatTexts = messages()
    .filter((message) => message.type === 'assistant')
    .flatMap((message) => message.message.content.map((block) => block.text));
  assert.equal(evidence.hold.reason, overload ? 'overloaded' : 'server_error');
  assert(evidence.crashed > 1, 'the SDK did not retry');
  const shown = JSON.stringify(evidence.chatTexts);
  assert.match(shown, new RegExp(overload ? CRASH : `The model server failed: ${CRASH}`));
  if (!overload) assert.doesNotMatch(shown, /overloaded|10\.0\.0\.7|hunter2/i);

  let page;
  let line;
  evidence.browser = process.env.VERIFY_DAEMON_ONLY !== '1';
  if (evidence.browser) {
    const { chromium } = createRequire(import.meta.url)('playwright');
    browser = await chromium.launch({
      headless: true,
      ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
    });
    const pairBase = `http://127.0.0.1:${port}`;
    const { code } = rpc('device.pair.create', { kind: 'human', name: 'Synthetic browser' });
    const storageState = await pairMessageCopyBrowser(browser, { pairBase, pairCode: code });
    page = await (
      await browser.newContext({ storageState, viewport: { width: 1280, height: 900 }, locale: 'en-US' })
    ).newPage();
    await page.goto(`${pairBase}/session/${sessionId}`, { waitUntil: 'domcontentloaded' });
    line = page.locator('[data-model-hold]');
    await line.waitFor({ timeout: 30_000 });
    evidence.holdLine = await line.innerText();
    evidence.pageText = await page.locator('[data-messages-container]').innerText();
    await page.screenshot({ path: join(evidenceDir, `held-${mode}.png`) });
    assert.match(evidence.holdLine, overload ? /is overloaded · retrying/ : /model server failed · retrying/);
    if (!overload) assert.doesNotMatch(evidence.pageText, /overloaded/i);
  }

  broken = false;
  await until('the held turn resumes by itself', 8, () =>
    messages().some((message) => message.type === 'result' && message.is_error === false)
  );
  evidence.secondsToRecover = Math.round((Date.now() - sentAt) / 1000);
  await until('the hold ends', 1, () => state().status === 'idle');
  assert(evidence.answered > 0);
  if (evidence.browser) {
    await page.getByText('MODEL_SERVER_RECOVERED', { exact: true }).waitFor({ timeout: 30_000 });
    await line.waitFor({ state: 'detached', timeout: 30_000 });
    await page.screenshot({ path: join(evidenceDir, `recovered-${mode}.png`) });
  }
  evidence.pass = true;
  console.log(`PASS ${mode}: ${evidence.holdLine ?? 'daemon only, page not checked'}`);
} finally {
  record?.();
  writeFileSync(join(evidenceDir, `observed-${mode}.json`), JSON.stringify(evidence, null, 2));
  await browser?.close();
  model.closeAllConnections();
  model.close();
}
